// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { detectEmbeddedSecret } from '@lotus-orch/shared/secret-scan';
import type { OpenApiToolSpec, OrchApiClient } from './orch-client';

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

// The model endpoint is a deployment-controlled, approved origin; never follow redirects
// carrying a Cognito token. Loopback HTTP is permitted for explicitly local demo/test use only.
export function modelCompletionUrl(endpoint: string, allowLocal = false): string {
  const url = new URL(endpoint);
  const loopback = allowLocal && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
  if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash)
    throw new Error('Unapproved model endpoint');
  const base = url.pathname.replace(/\/+$/, '');
  url.pathname = base.endsWith('/chat/completions') ? base : base + (base.endsWith('/v1') ? '/chat/completions' : '/v1/chat/completions');
  return url.toString();
}
// Keep the complete conversation on screen, but bound only the model-facing context.
export function recentModelHistory(messages: ModelMessage[]): ModelMessage[] {
  const selected: ModelMessage[] = [];
  let remaining = 24000;
  for (const msg of messages.slice(-16).reverse()) {
    if (remaining <= 0) break;
    const content = msg.content ?? '';
    const cap = Math.min(remaining, 8000);
    const clipped = content.length > cap ? content.slice(0, Math.max(0, cap - 24)) + ' [message truncated]' : content;
    selected.unshift({ ...msg, content: clipped });
    remaining -= clipped.length;
  }
  return selected;
}
export function modelRequest(model: string, messages: ModelMessage[], tools: unknown[]) {
  if (!model || messages.length < 1 || messages.length > 60 || tools.length > 14 || detectEmbeddedSecret(messages) ||
      messages.some(m => !['system','user','assistant','tool'].includes(m.role) ||
        (m.content !== null && (typeof m.content !== 'string' || m.content.length > 18000))))
    throw new Error('Invalid or sensitive assistant request');
  return { model, messages, max_tokens: 1024, stream: false, ...(tools.length ? { tools } : {}) };
}
export async function runModelTurn(params: {
  litellmEndpoint: string;
  model: string;
  apiKey?: string;
  messages: ModelMessage[];
  tools: OpenApiToolSpec[];
  orchClient: OrchApiClient;
  timeoutMs?: number;
  allowLocal?: boolean;
}): Promise<string> {
  const { litellmEndpoint, model, apiKey, messages, tools, orchClient, timeoutMs = 12000 } = params;
  const endpoint = modelCompletionUrl(litellmEndpoint, params.allowLocal);
  const local = params.allowLocal && ['127.0.0.1', 'localhost'].includes(new URL(endpoint).hostname);
  if (!local && !apiKey) throw new Error('Model authorization is missing');

  const openAiTools = tools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.operationId,
      description: t.summary,
      parameters: t.parametersJsonSchema,
    },
  }));

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const convo = [...messages];
  const deadline = Date.now() + 35000;
  for (let round = 0; round < 5; round++) {
    if (Date.now() >= deadline) throw new Error('Assistant turn timed out');
    const res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      headers,
      signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, deadline - Date.now()))),
      body: JSON.stringify(modelRequest(model, convo, openAiTools)),
    });
    if (!res.ok) {
      throw new Error(`Model endpoint returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          tool_calls?: Array<{
            id: string;
            type: 'function';
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };

    const msg = data.choices?.[0]?.message;
    if (!msg) {
      throw new Error('Invalid model response');
    }
    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      const text = msg.content?.trim();
      return text || 'Ready for your next step.';
    }

    convo.push({
      role: 'assistant',
      content: msg.content ?? null,
      tool_calls: msg.tool_calls,
    });

    if (msg.tool_calls.length > 8) throw new Error('Too many assistant tool requests');
    for (const tc of msg.tool_calls) {
      if (Date.now() >= deadline) throw new Error('Assistant turn timed out');
      const spec = tools.find((t) => t.operationId === tc.function.name);
      let toolResult: unknown;
      if (!spec) {
        toolResult = { error: `Unknown tool: ${tc.function.name}` };
      } else {
        try {
          const parsedArgs = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
          toolResult = await orchClient.executeGeneratedTool(spec, parsedArgs, AbortSignal.timeout(Math.max(1, deadline - Date.now())));
        } catch (err) {
          toolResult = { error: 'This operation is unavailable.' };
        }
      }
      convo.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(toolResult),
      });
    }
  }

  throw new Error('Assistant exceeded its tool-call limit');
}

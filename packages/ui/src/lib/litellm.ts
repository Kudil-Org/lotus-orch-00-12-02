// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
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

export async function runModelTurn(params: {
  litellmEndpoint: string;
  model: string;
  apiKey?: string;
  messages: ModelMessage[];
  tools: OpenApiToolSpec[];
  orchClient: OrchApiClient;
  timeoutMs?: number;
}): Promise<string> {
  const { litellmEndpoint, model, apiKey, messages, tools, orchClient, timeoutMs = 12000 } = params;
  const endpoint = `${litellmEndpoint.replace(/\/+$/, '')}/v1/chat/completions`;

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
  for (let round = 0; round < 5; round++) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model,
        messages: convo,
        max_tokens: 1024,
        stream: false,
        tools: openAiTools,
      }),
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
      return 'Your onboarding run is updated.';
    }
    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      const text = msg.content?.trim() || msg.reasoning_content?.trim();
      return text || 'Ready for your next step.';
    }

    convo.push({
      role: 'assistant',
      content: msg.content ?? null,
      tool_calls: msg.tool_calls,
    });

    for (const tc of msg.tool_calls) {
      const spec = tools.find((t) => t.operationId === tc.function.name);
      let toolResult: unknown;
      if (!spec) {
        toolResult = { error: `Unknown tool: ${tc.function.name}` };
      } else {
        try {
          const parsedArgs = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
          toolResult = await orchClient.executeGeneratedTool(spec, parsedArgs);
        } catch (err) {
          toolResult = { error: err instanceof Error ? err.message : 'Tool execution failed' };
        }
      }
      convo.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(toolResult),
      });
    }
  }

  return 'Completed tool updates.';
}

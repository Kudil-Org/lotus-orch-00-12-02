// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useLocalRuntime,
  type ChatModelAdapter,
} from '@assistant-ui/react';
import openApiToolsJson from './generated/openapi-tools.json';
import { ConsentCard } from './components/ConsentCard';
import { DesktopViewerCard } from './components/DesktopViewerCard';
import { DynamicFormCard } from './components/DynamicFormCard';
import { OperatorPanel } from './components/OperatorPanel';
import { RemovalCard } from './components/RemovalCard';
import { runModelTurn, type ModelMessage } from './lib/litellm';
import {
  OrchApiClient,
  type OpenApiToolSpec,
  type UiCustomerRecord,
  type UiDesktopToken,
  type UiRemoval,
  type UiRunRecord,
} from './lib/orch-client';

interface RuntimeConfig {
  endpointUrl: string;
  cognitoRegion: string;
  cognitoDomain?: string;
  cognitoUserPoolId: string;
  cognitoAppClientId: string;
  litellmEndpoint: string;
  litellmModel?: string;
  operatorGroup?: string;
}

const GENERATED_TOOLS = openApiToolsJson as OpenApiToolSpec[];

function parseJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2 || !parts[1]) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(atob(padded)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function getInitialToken(): string {
  if (typeof window === 'undefined') return '';
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const idToken = hash.get('id_token') || hash.get('access_token');
  if (idToken) {
    window.sessionStorage.setItem('orch_token', idToken);
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    return idToken;
  }
  return window.sessionStorage.getItem('orch_token') ?? '';
}

function UserMessage() {
  return (
    <MessagePrimitive.Root className="orch-msg orch-msg-user">
      <MessagePrimitive.Parts />
    </MessagePrimitive.Root>
  );
}

function AssistantMessage() {
  return (
    <MessagePrimitive.Root className="orch-msg orch-msg-assistant">
      <MessagePrimitive.Parts />
    </MessagePrimitive.Root>
  );
}

function OrchChatCard({
  modelAdapter,
  run,
  systemNotices,
}: {
  modelAdapter: ChatModelAdapter;
  run: UiRunRecord | null;
  systemNotices: string[];
}) {
  const runtime = useLocalRuntime(modelAdapter);
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <div className="orch-card">
        <ThreadPrimitive.Root>
          <ThreadPrimitive.Viewport className="orch-thread">
            {run?.steps
              .filter((s) => s.kind === 'say' && s.status === 'done')
              .map((s) => (
                <div key={s.id} className="orch-msg orch-msg-assistant" data-testid={`say-step-${s.id}`}>
                  {s.name}
                </div>
              ))}
            {run?.waiting_for?.says && (
              <div className="orch-msg orch-msg-assistant" data-testid="waiting-says">
                {run.waiting_for.says}
              </div>
            )}
            {systemNotices.map((n, idx) => (
              <div key={idx} className="orch-msg orch-msg-assistant">
                {n}
              </div>
            ))}
            <ThreadPrimitive.Messages
              components={{
                UserMessage,
                AssistantMessage,
              }}
            />
          </ThreadPrimitive.Viewport>
          <ComposerPrimitive.Root className="orch-composer">
            <ComposerPrimitive.Input
              className="orch-input"
              placeholder="Ask a question or ask to open your office…"
            />
            <ComposerPrimitive.Send className="orch-btn orch-btn-primary">
              Send
            </ComposerPrimitive.Send>
          </ComposerPrimitive.Root>
        </ThreadPrimitive.Root>
      </div>
    </AssistantRuntimeProvider>
  );
}

export function App() {
  const [config, setConfig] = useState<RuntimeConfig>(() => ({
    endpointUrl: import.meta.env.VITE_ORCH_ENDPOINT ?? window.location.origin,
    cognitoRegion: import.meta.env.VITE_COGNITO_REGION ?? 'ap-south-1',
    cognitoUserPoolId: import.meta.env.VITE_COGNITO_USER_POOL_ID ?? '',
    cognitoAppClientId: import.meta.env.VITE_COGNITO_APP_CLIENT_ID ?? '',
    litellmEndpoint: import.meta.env.VITE_LITELLM_ENDPOINT ?? '',
    litellmModel: import.meta.env.VITE_LITELLM_MODEL ?? 'gpt-4o-mini',
    operatorGroup: import.meta.env.VITE_OPERATOR_GROUP ?? 'orch-operators',
  }));
  const [token, setToken] = useState<string>(getInitialToken);
  const [tokenDraft, setTokenDraft] = useState('');
  const [customers, setCustomers] = useState<UiCustomerRecord[]>([]);
  const [run, setRun] = useState<UiRunRecord | null>(null);
  const [desktop, setDesktop] = useState<UiDesktopToken | null>(null);
  const [desktopErr, setDesktopErr] = useState<string | null>(null);
  const [removal, setRemoval] = useState<UiRemoval | null>(null);
  const [removalErr, setRemovalErr] = useState<string | null>(null);
  const [showRemoval, setShowRemoval] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [consentNote, setConsentNote] = useState<string | null>(null);
  const [systemNotices, setSystemNotices] = useState<string[]>([]);

  useEffect(() => {
    fetch('/orch-config.json')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: RuntimeConfig | null) => {
        if (data && data.endpointUrl) {
          setConfig((prev) => ({ ...prev, ...data }));
        }
      })
      .catch(() => {});
  }, []);

  const claims = useMemo(() => (token ? parseJwtPayload(token) : null), [token]);
  const isOperator = useMemo(() => {
    const groups = claims?.['cognito:groups'];
    const opGroup = config.operatorGroup ?? 'orch-operators';
    if (Array.isArray(groups)) {
      return groups.map(String).includes(opGroup);
    }
    if (typeof groups === 'string') {
      return groups.includes(opGroup);
    }
    return false;
  }, [claims, config.operatorGroup]);

  const client = useMemo(
    () => (token ? new OrchApiClient(config.endpointUrl, token) : null),
    [config.endpointUrl, token],
  );

  const loadState = useCallback(async () => {
    if (!client) return;
    setError(null);
    try {
      const list = await client.listCustomers();
      setCustomers(list.customers);
      if (!isOperator && list.customers[0]) {
        const cust = list.customers[0];
        const runData = await client.getRun(cust.customer_guid);
        setRun(runData);
      } else {
        setRun(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load Orch state.');
    }
  }, [client, isOperator]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const activeCustomer = !isOperator ? customers[0] ?? null : null;

  const modelAdapter: ChatModelAdapter = useMemo(
    () => ({
      async run({ messages }) {
        if (!client) {
          return { content: [{ type: 'text', text: 'Please sign in first.' }] };
        }
        if (!config.litellmEndpoint) {
          return {
            content: [
              {
                type: 'text',
                text: activeCustomer
                  ? `You are on step "${run?.waiting_for?.step ?? activeCustomer.step ?? 'ready'}". Use the card below to continue.`
                  : 'Use the operator overview below to manage customers.',
              },
            ],
          };
        }

        const modelMessages: ModelMessage[] = [
          {
            role: 'system',
            content:
              'You are the Lotus Cloud Office assistant. Guide the user clearly. Never ask for passwords, keys, or card numbers.',
          },
          ...messages.map((m) => ({
            role: m.role as 'user' | 'assistant',
            content: m.content
              .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
              .map((p) => p.text)
              .join('\n'),
          })),
        ];

        try {
          const reply = await runModelTurn({
            litellmEndpoint: config.litellmEndpoint,
            model: config.litellmModel ?? 'gpt-4o-mini',
            messages: modelMessages,
            tools: GENERATED_TOOLS,
            orchClient: client,
          });
          await loadState();
          return { content: [{ type: 'text', text: reply }] };
        } catch {
          return {
            content: [
              {
                type: 'text',
                text: activeCustomer
                  ? `You are currently at "${run?.waiting_for?.step ?? activeCustomer.step ?? 'ready'}" (office: ${activeCustomer.office.state}).`
                  : `Operator view loaded (${customers.length} customer record(s)).`,
              },
            ],
          };
        }
      },
    }),
    [activeCustomer, client, config.litellmEndpoint, config.litellmModel, customers.length, loadState, run?.waiting_for?.step],
  );

  function notifyModelFormSubmitted(stepId: string, newStatus: string) {
    // SOW W31 / A12: Tell the model only that the form was sent — never any form answers.
    setSystemNotices((prev) => [
      ...prev,
      `Step "${stepId}" submitted (${newStatus}).`,
    ]);
    if (config.litellmEndpoint && client) {
      void runModelTurn({
        litellmEndpoint: config.litellmEndpoint,
        model: config.litellmModel ?? 'gpt-4o-mini',
        messages: [
          {
            role: 'system',
            content: 'Acknowledge completion briefly. Never ask for private answers.',
          },
          {
            role: 'user',
            content: JSON.stringify({ event: 'form_submitted', step: stepId, run_status: newStatus }),
          },
        ],
        tools: GENERATED_TOOLS,
        orchClient: client,
      }).catch(() => {});
    }
  }

  async function handleFormSubmit(answers: Record<string, string | boolean>) {
    if (!client || !activeCustomer || !run?.waiting_for) return;
    setBusy(true);
    setError(null);
    const stepId = run.waiting_for.step;
    try {
      const updated = await client.answerStep(activeCustomer.customer_guid, {
        step: stepId,
        answers,
        yes: null,
      });
      setRun(updated);
      notifyModelFormSubmitted(stepId, updated.status);
      await loadState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Submission refused.');
    } finally {
      setBusy(false);
    }
  }

  async function handleConsent(approved: boolean) {
    if (!client || !activeCustomer || !run?.waiting_for) return;
    setBusy(true);
    setError(null);
    setConsentNote(null);
    const stepId = run.waiting_for.step;
    try {
      const updated = await client.answerStep(activeCustomer.customer_guid, {
        step: stepId,
        answers: null,
        yes: approved,
      });
      setRun(updated);
      if (!approved) {
        setConsentNote('No machine was created. Your setup remains waiting whenever you are ready.');
      } else {
        notifyModelFormSubmitted(stepId, updated.status);
        await loadState();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not record confirmation.');
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenDesktop() {
    if (!client || !activeCustomer) return;
    setBusy(true);
    setDesktopErr(null);
    try {
      const tok = await client.getDesktop(activeCustomer.customer_guid);
      setDesktop(tok);
    } catch (err) {
      setDesktopErr(err instanceof Error ? err.message : 'Desktop is not ready yet.');
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmLeave() {
    if (!client || !activeCustomer) return;
    setBusy(true);
    setRemovalErr(null);
    try {
      const res = await client.removeOffice(activeCustomer.customer_guid);
      setRemoval(res);
      setDesktop(null);
      await loadState();
    } catch (err) {
      setRemovalErr(err instanceof Error ? err.message : 'Removal failed.');
    } finally {
      setBusy(false);
    }
  }

  function handleSignOut() {
    window.sessionStorage.removeItem('orch_token');
    setToken('');
    setTokenDraft('');
    setCustomers([]);
    setRun(null);
    setDesktop(null);
    setDesktopErr(null);
    setRemoval(null);
    setRemovalErr(null);
    setShowRemoval(false);
    setConsentNote(null);
    setError(null);
    setSystemNotices([]);
  }

  const cognitoHost = config.cognitoDomain
    ? config.cognitoDomain
    : config.cognitoUserPoolId
      ? `${config.cognitoUserPoolId.replace(/_/g, '').toLowerCase()}.auth.${config.cognitoRegion}.amazoncognito.com`
      : '';
  const cognitoLoginUrl = cognitoHost && config.cognitoAppClientId
    ? `https://${cognitoHost}/login?client_id=${encodeURIComponent(config.cognitoAppClientId)}&response_type=token&scope=openid+email+profile&redirect_uri=${encodeURIComponent(window.location.origin)}`
    : null;

  return (
    <div className="orch-shell">
      <header className="orch-topbar">
        <div className="orch-brand">Lotus Cloud Office</div>
        <div>
          {token ? (
            <button
              type="button"
              className="orch-btn orch-btn-secondary"
              onClick={handleSignOut}
              data-testid="sign-out-btn"
            >
              Sign out
            </button>
          ) : null}
        </div>
      </header>

      {!token ? (
        <div className="orch-card" data-testid="signin-card">
          <h1 className="orch-card-title">Sign in to Orch</h1>
          <p className="orch-card-intro">
            Sign in with your Cognito account to continue your onboarding or manage offices.
          </p>
          {cognitoLoginUrl && (
            <div className="orch-action-row">
              <a href={cognitoLoginUrl} className="orch-btn orch-btn-primary">
                Sign in with Cognito
              </a>
            </div>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (tokenDraft.trim()) {
                window.sessionStorage.setItem('orch_token', tokenDraft.trim());
                setToken(tokenDraft.trim());
              }
            }}
          >
            <label className="orch-label" htmlFor="bearer-token-input">
              Sign-in token
            </label>
            <input
              id="bearer-token-input"
              className="orch-input"
              type="password"
              value={tokenDraft}
              onChange={(e) => setTokenDraft(e.target.value)}
              placeholder="Paste Cognito JWT token"
            />
            <div className="orch-action-row">
              <button type="submit" className="orch-btn orch-btn-primary" data-testid="signin-submit">
                Continue
              </button>
            </div>
          </form>
        </div>
      ) : (
        <>
          <OrchChatCard
            key={token}
            modelAdapter={modelAdapter}
            run={run}
            systemNotices={systemNotices}
          />

          {error && (
            <div className="orch-card orch-error" role="alert" data-testid="global-error">
              {error}
            </div>
          )}

          {isOperator && client && (
            <OperatorPanel customers={customers} client={client} onRefresh={loadState} />
          )}

          {!isOperator && run?.waiting_for?.wants === 'form' && run.waiting_for.form && (
            <DynamicFormCard
              key={`${run.waiting_for.step}-${run.waiting_for.form.id}`}
              form={run.waiting_for.form}
              accessGrantAddress={run.waiting_for.access_grant_address}
              submitting={busy}
              serverError={error}
              onSubmit={handleFormSubmit}
            />
          )}

          {!isOperator && run?.waiting_for?.wants === 'yes' && (
            <ConsentCard
              stepId={run.waiting_for.step}
              says={run.waiting_for.says}
              submitting={busy}
              note={consentNote}
              onDecide={handleConsent}
            />
          )}

          {!isOperator &&
            activeCustomer &&
            activeCustomer.office.state === 'ready' &&
            activeCustomer.status !== 'left' && (
              <DesktopViewerCard
                desktop={desktop}
                loading={busy}
                error={desktopErr}
                onOpenDesktop={handleOpenDesktop}
              />
            )}

          {!isOperator && activeCustomer && (activeCustomer.office.state === 'ready' || activeCustomer.status === 'leaving' || activeCustomer.status === 'left' || showRemoval) && (
            <>
              {!showRemoval && !removal && activeCustomer.status !== 'leaving' && activeCustomer.status !== 'left' ? (
                <div className="orch-action-row">
                  <button
                    type="button"
                    className="orch-btn orch-btn-secondary"
                    onClick={() => setShowRemoval(true)}
                    data-testid="show-removal-btn"
                  >
                    Leave & remove my office
                  </button>
                </div>
              ) : (
                <RemovalCard
                  removal={removal}
                  submitting={busy}
                  error={removalErr}
                  onConfirmLeave={handleConfirmLeave}
                />
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

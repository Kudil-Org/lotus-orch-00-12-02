// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { createContext, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useLocalRuntime,
  useAuiState,
  type ChatModelAdapter,
  type ChatModelRunOptions,
} from '@assistant-ui/react';
import openApiToolsJson from './generated/openapi-tools.json';
import { ConsentCard } from './components/ConsentCard';
import { DesktopViewerCard } from './components/DesktopViewerCard';
import { DynamicFormCard } from './components/DynamicFormCard';
import { useOperatorConversation } from './components/OperatorConversation';
import { correction, helpFor, nextField, officeGuide, parseReply, question, quickReplies, recommendOffice } from './lib/conversational-form';
import { validateUiField } from './lib/form-validator';
import { RemovalCard } from './components/RemovalCard';
import { runModelTurn } from './lib/litellm';
import { responseFrames, waitForStream } from './lib/response-stream';
import { latestTurnScrollTop } from './lib/chat-scroll';
import { officeIsReady, useTimeline, type TimelineEntry } from './lib/conversation-timeline';
import {
  OrchApiClient,
  type OpenApiToolSpec,
  type UiCustomerRecord,
  type UiDesktopToken,
  type UiRemoval,
  type UiRunRecord,
} from './lib/orch-client';
import { initialize, signIn, signOut, type Config } from './lib/login';
const GENERATED_TOOLS = openApiToolsJson as OpenApiToolSpec[];
function looksSensitive(value: string): boolean {
  return /(?:AKIA|ASIA)[A-Z0-9]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:sk|ghp|xoxb)[-_][A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|(?:password|secret|api[_ -]?key|access[_ -]?key|otp|authentication code|token)\s*[:=]\s*\S+/i.test(value) ||
    /\b(?:\d[ -]?){13,19}\b/.test(value);
}
// Free text is displayed locally; only these task-related topic prompts are
// sent to the model, never a customer's entered field value or operator PII.
function modelTopic(question:string): string | null {
  if (/\b(?:backup|snapshot|retention)\b/i.test(question)) return 'Explain the office backup and retention policy.';
  if (/\b(?:cost|bill|price|payment|charge|card)\b/i.test(question)) return 'Explain AWS billing and the requirement for customer approval.';
  if (/\b(?:region|size|memory|cpu|disk)\b/i.test(question)) return 'Explain available office sizes and regions.';
  if (/\b(?:access|role|permission|cloudformation|stack)\b/i.test(question)) return 'Explain the customer-controlled AWS access grant.';
  if (/\b(?:desktop|browser|certificate)\b/i.test(question)) return 'Explain the cloud desktop and how to open it.';
  if (/\b(?:gmail|google|aws account|sign.up)\b/i.test(question)) return 'Explain the account setup process without creating accounts for the customer.';
  if (/\b(?:privacy|security|password|credential)\b/i.test(question)) return 'Explain the security boundary and what must never be shared.';
  return null;
}

function parseJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2 || !parts[1]) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(
      new TextDecoder().decode(Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0))),
    ) as Record<string, unknown>;
  } catch {
    return null;
  }
}
const ActivePromptContext=createContext<string|undefined>(undefined);
type MessageCard = { node: ReactNode; hidden?: boolean };
const MessageCardsContext=createContext<ReadonlyMap<string,MessageCard>>(new Map());
const CardInteractionContext=createContext(false);
function UserMessage() {
  return (
    <MessagePrimitive.Root className="orch-msg orch-msg-user" data-chat-role="user">
      <MessagePrimitive.Parts />
    </MessagePrimitive.Root>
  );
}

function AssistantMessage() {
  const activePrompt=useContext(ActivePromptContext);
  const id=useAuiState(s=>s.message.id);
  const custom=useAuiState(s=>s.message.metadata.custom);
  const cards=useContext(MessageCardsContext);
  const cardsLocked=useContext(CardInteractionContext);
  const cardId=typeof custom.timelineCard==='string'?custom.timelineCard:undefined;
  const card=cardId?cards.get(cardId):undefined;
  const running=useAuiState(s=>s.message.status?.type==='running');
  const hasText=useAuiState(s=>s.message.content.some(p=>p.type==='text'&&p.text.length>0));
  const isPrompt=id===activePrompt&&typeof custom.workflowPrompt==='string';
  return (
    <div className={'assistant-message-row'+(isPrompt?' current-question':'')+(running&&!hasText?' thinking-row':'')} data-chat-role="assistant" data-timeline-card={cardId} hidden={card?.hidden} data-testid={isPrompt?'waiting-says':typeof custom.sayStep==='string'?'say-step-'+custom.sayStep:undefined}>
      <span className="message-avatar"><Mark /></span>
      <div className="assistant-message-content">
      {(!cardId||custom.cardHasText===true)&&<MessagePrimitive.Root className="orch-msg orch-msg-assistant" data-testid={isPrompt?'current-question':undefined} data-streaming={running&&hasText?'true':undefined}>
        {running&&!hasText?<Status>Thinking</Status>:<MessagePrimitive.Parts />}
      </MessagePrimitive.Root>}
      {card&&<div className="timeline-card" inert={cardsLocked}>{card.node}</div>}
      </div>
    </div>
  );
}

function Mark() {
  return (
    <svg className="mark" viewBox="0 0 40 40" aria-hidden="true">
      <path d="M20 4 Q7 17 20 29 Q33 17 20 4" fill="currentColor" />
      <path
        d="M4 13 Q3 31 20 34 Q19 19 4 13M36 13 Q37 31 20 34 Q21 19 36 13"
        fill="currentColor"
        opacity=".76"
      />
    </svg>
  );
}
function Status({ children }: { children: ReactNode }) {
  return (
    <div className="activity" role="status" aria-live="polite">
      <span className="dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      {children}
    </div>
  );
}
function Entry({ config, enter, error }: { config: Config; enter: (t: string) => void; error: string }) {
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  return (
    <main className="entry">
      <section className="intro">
        <div className="brand">
          <Mark />
          Lotus <span>Cloud Office</span>
        </div>
        <div className="intro-copy">
          <p className="eyebrow">YOUR PERSONAL WORKSPACE</p>
          <h1>
            Your office,
            <br />
            wherever you are.
          </h1>
          <p>
            Set up a private cloud desktop, open it in your browser and keep your work in your own AWS
            account.
          </p>
        </div>
        <svg viewBox="0 0 480 215" className="art" aria-hidden="true">
          <defs>
            <linearGradient id="glass" x1="0" x2="1" y2="1">
              <stop stopColor="#ffffff" stopOpacity=".9" />
              <stop offset="1" stopColor="#d4ccff" stopOpacity=".46" />
            </linearGradient>
          </defs>
          <ellipse
            cx="240"
            cy="120"
            rx="226"
            ry="56"
            transform="rotate(-15 240 120)"
            fill="none"
            stroke="#d3cbff"
            opacity=".55"
          />
          <g transform="translate(130 24) rotate(-4 110 78)">
            <rect x="16" y="18" width="230" height="148" rx="15" fill="#b2a8fc" opacity=".26" />
            <rect width="230" height="148" rx="15" fill="url(#glass)" stroke="white" />
            <path d="M1 28H229" stroke="white" />
            {[15, 26, 37].map((x) => (
              <circle key={x} cx={x} cy="14" r="3" fill="#8671d4" />
            ))}
            <rect x="13" y="42" width="57" height="93" rx="6" fill="#7763d4" opacity=".45" />
            {[55, 68, 81, 94].map((y) => (
              <path key={y} d={'M24 ' + y + 'h31'} stroke="white" strokeWidth="4" strokeLinecap="round" />
            ))}
            <rect x="82" y="42" width="134" height="93" rx="6" fill="#fff" opacity=".86" />
            <path d="M128 103a13 13 0 1 1 3-26 20 20 0 0 1 38 5 11 11 0 0 1-1 22Z" fill="#7762dc" />
          </g>
          <path
            d="M89 151l6 14 14 6-14 5-6 15-6-15-14-5 14-6ZM385 49l5 10 10 5-10 4-5 11-4-11-11-4 11-5Z"
            fill="#b5f4e2"
          />
        </svg>
      </section>
      <section className="entry-panel">
        <div>
          <span className="entry-icon">
            <Mark />
          </span>
          <h2>Welcome to Lotus</h2>
          {config.demo ? (
            <>
              <p>Choose a view to explore the local demo.</p>
              <button
                className="role-button"
                onClick={() => enter(config.demo!.customer)}
                data-testid="demo-customer"
              >
                <span>
                  Customer<small>Set up and open your office</small>
                </span>
                →
              </button>
              <button
                className="role-button"
                onClick={() => enter(config.demo!.operator)}
                data-testid="demo-operator"
              >
                <span>
                  Operator<small>Invite customers and manage offices</small>
                </span>
                →
              </button>
              <p className="demo-note">
                Local simulation · Use sample details only. No emails, AWS changes or charges.
              </p>
            </>
          ) : config.testMode ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                enter(input);
              }}
            >
              <label htmlFor="bearer-token-input">Local test identity</label>
              <input
                className="orch-input"
                id="bearer-token-input"
                value={input}
                onChange={(e) => setInput(e.target.value)}
              />
              <button className="orch-btn orch-btn-primary" data-testid="signin-submit">
                Continue
              </button>
            </form>
          ) : (
            <>
              <p>
                Sign in with the account from your invitation. You can return to your saved step anytime.
              </p>
              <button
                disabled={busy}
                className="orch-btn orch-btn-primary"
                onClick={() => {
                  setBusy(true);
                  void signIn(config).catch((e) => {
                    setFailure(e.message);
                    setBusy(false);
                  });
                }}
              >
                Sign in with Cognito →
              </button>
              {busy && <Status>Opening secure sign-in</Status>}
            </>
          )}
          {(failure || error) && (
            <p role="alert" className="orch-error">
              {failure || error}
            </p>
          )}
        </div>
      </section>
    </main>
  );
}

function Thread({
  adapter,
  entries,
  cards,
  latestRequest,
  intro,
  prompt,
  activity,
  thinking = false,
  suggestions = [],
  collecting = false,
  operator = false,
  disabled = false,
}: {
  adapter: ChatModelAdapter;
  entries: readonly TimelineEntry[];
  cards: ReadonlyMap<string,MessageCard>;
  latestRequest: number;
  intro: {id:string;text:string}[];
  prompt?: {key:string;text:string};
  activity: string;
  thinking?: boolean;
  suggestions?: string[];
  collecting?: boolean;
  operator?: boolean;
  disabled?: boolean;
}) {
  const runtime = useLocalRuntime(adapter);
  // Observe only the tail/run transition, not every streamed character. The
  // message component itself subscribes to streamed content.
  const revision=useSyncExternalStore(runtime.thread.subscribe,()=>{
    const s=runtime.thread.getState();
    return `${s.messages.length}:${s.messages.at(-1)?.id??''}:${s.isRunning}`;
  });
  const snapshot=runtime.thread.getState();
  const running=snapshot.isRunning||thinking;
  const tail=snapshot.messages.at(-1);
  const latestPrompt=snapshot.messages.findLast(m=>typeof m.metadata.custom.workflowPrompt==='string');
  const activePrompt=prompt&&latestPrompt?.metadata.custom.workflowPrompt===prompt.key?latestPrompt:undefined;
  const promptPending=!!prompt&&!running&&!activePrompt;
  const seenIntro=useRef(new Set<string>());
  const seenCards=useRef(new Set<string>());
  useEffect(() => {
    const live=runtime.thread.getState();
    if(running||disabled||live.isRunning||live.messages.at(-1)?.role==='user')return;
    // System-authored workflow messages belong to the same chronological thread.
    // Appending an assistant message never invokes the adapter or the backend.
    for(const item of intro){
      if(!item.text||seenIntro.current.has(item.id))continue;
      seenIntro.current.add(item.id);
      runtime.thread.append({role:'assistant',content:[{type:'text',text:item.text}],metadata:{custom:{sayStep:item.id}},startRun:false});
    }
    const latest=runtime.thread.getState().messages.findLast(m=>typeof m.metadata.custom.workflowPrompt==='string');
    if(prompt&&latest?.metadata.custom.workflowPrompt!==prompt.key){
      runtime.thread.append({role:'assistant',content:[{type:'text',text:prompt.text}],metadata:{custom:{workflowPrompt:prompt.key}},startRun:false});
    }
    for(const item of entries){
      if(seenCards.current.has(item.id))continue;
      seenCards.current.add(item.id);
      runtime.thread.append({role:'assistant',content:[{type:'text',text:item.text||' '}],metadata:{custom:{timelineCard:item.id,cardHasText:!!item.text}},startRun:false});
    }
  },[runtime,revision,running,disabled,intro,prompt,entries]);
  const inputLocked=running||disabled||promptPending||entries.some(item=>!seenCards.current.has(item.id));
  // Workflow cards share the conversation viewport, but the latest message,
  // not the bottom of an arbitrarily tall form/report/desktop, is the anchor.
  const viewportRef=useRef<HTMLDivElement>(null);
  const messagesRef=useRef<HTMLDivElement>(null);
  const [latestOutside,setLatestOutside]=useState(false);
  const follow=useRef(true);
  const previousTail=useRef<string|undefined>(undefined);
  const previousLatestRequest=useRef(latestRequest);
  const latestRows=useCallback(()=>Array.from(messagesRef.current?.querySelectorAll<HTMLElement>('[data-chat-role]:not([hidden])')??[]),[]);
  const measureLatest=useCallback(()=>{
    const viewport=viewportRef.current;
    const last=latestRows().at(-1);
    if(!viewport||!last){setLatestOutside(false);return;}
    const view=viewport.getBoundingClientRect(), row=last.getBoundingClientRect();
    setLatestOutside(row.bottom < view.top+8 || row.top > view.bottom-8 || row.bottom > view.bottom+12);
  },[latestRows]);
  const goLatest=useCallback(()=>{
    const viewport=viewportRef.current;
    // A manually edited form may advance its conversational prompt as the
    // user types. Do not scroll that focused input out of view.
    if(viewport?.querySelector('.timeline-card :is(input,select,textarea):focus'))return;
    const rows=latestRows();
    const last=rows.at(-1);
    if(!viewport||!last)return;
    const previous=rows.at(-2);
    const first=last.dataset.chatRole==='assistant'&&previous?.dataset.chatRole==='user'?previous:last;
    const top=viewport.getBoundingClientRect().top;
    viewport.scrollTop=latestTurnScrollTop({
      turnTop:first.getBoundingClientRect().top-top+viewport.scrollTop,
      responseBottom:last.getBoundingClientRect().bottom-top+viewport.scrollTop,
      viewportHeight:viewport.clientHeight,scrollHeight:viewport.scrollHeight,
    });
    measureLatest();
  },[latestRows,measureLatest]);
  useLayoutEffect(()=>{
    if(previousLatestRequest.current!==latestRequest){
      previousLatestRequest.current=latestRequest;
      follow.current=true;
    }
    if(tail?.id!==previousTail.current){
      if(!running||tail?.role==='user'||previousTail.current===undefined)follow.current=true;
      previousTail.current=tail?.id;
    }
    if(follow.current)goLatest();
    else measureLatest();
    const frame=requestAnimationFrame(()=>{if(follow.current)goLatest();else measureLatest();});
    return()=>cancelAnimationFrame(frame);
  },[revision,running,goLatest,measureLatest,tail?.id,tail?.role,latestRequest]);
  useEffect(()=>{
    if(!messagesRef.current)return;
    const observer=new ResizeObserver(()=>{if(follow.current)goLatest();else measureLatest();});
    observer.observe(messagesRef.current);
    return()=>observer.disconnect();
  },[goLatest,measureLatest]);
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root className="thread">
        <div className="thread-position">
          <ThreadPrimitive.Viewport ref={viewportRef} className="viewport" autoScroll={false} turnAnchor="bottom" scrollToBottomOnRunStart={false} scrollToBottomOnInitialize={false} scrollToBottomOnThreadSwitch={false} onScroll={measureLatest} onFocusCapture={e=>{if((e.target as HTMLElement).closest?.(".desktop-card"))follow.current=false;}} onWheel={()=>{follow.current=false;}} onTouchStart={()=>{follow.current=false;}}>
            <div className="lane" aria-label="Conversation history">
              <div ref={messagesRef} className="message-history">
              <ActivePromptContext.Provider value={activePrompt?.id}>
                <MessageCardsContext.Provider value={cards}>
                <CardInteractionContext.Provider value={running||disabled}>
                <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage }} />
                </CardInteractionContext.Provider>
                </MessageCardsContext.Provider>
              </ActivePromptContext.Provider>
              </div>
            </div>
          </ThreadPrimitive.Viewport>
          {latestOutside && <button className="jump-latest" type="button" aria-label="Scroll to latest message" title="Scroll to latest message" onClick={()=>{follow.current=true;goLatest();}}>Latest reply</button>}
        </div>
        <div className="dock">
          {activity && activity !== 'Thinking' && <Status>{activity}</Status>}
          {suggestions.length > 0 && <div className="chat-suggestions" aria-label="Suggested questions">
            {suggestions.map(question => <ThreadPrimitive.Suggestion key={question} prompt={question} send disabled={inputLocked}>{question}</ThreadPrimitive.Suggestion>)}
          </div>}
          <ComposerPrimitive.Root className="orch-composer">
            <ComposerPrimitive.Input
              className="compose-input"
              placeholder={operator?'Ask Lotus to manage customers...':collecting?'Type your answer or ask a question...':'Ask Lotus anything about your office.'}
              aria-label="Message Lotus"
              submitMode={inputLocked?'none':'enter'}
              addAttachmentOnPaste={false}
              maxRows={5}
              rows={1}
            />
            <ComposerPrimitive.Send className="send" aria-label="Send message" disabled={inputLocked}>
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="m22 2-7 20-4-9L2 9l20-7ZM22 2 11 13" />
              </svg>
            </ComposerPrimitive.Send>
          </ComposerPrimitive.Root>
          <div className="caption">{collecting?'Your answers are checked privately. Never share passwords or payment details.':'Never share passwords or payment details.'}</div>
        </div>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}

export function App() {
  const [config, setConfig] = useState<Config>();
  const [startup, setStartup] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    void initialize()
      .then(({ config, token }) => {
        setConfig(config);
        setToken(token);
      })
      .catch((e) => setStartup(e.message));
  }, []);
  if (!config)
    return (
      <div className="center">
        {startup ? (
          <>
            <p>{startup}</p>
            <button className="orch-btn" onClick={() => location.assign('/')}>
              Try again
            </button>
          </>
        ) : (
          <Status>Opening Lotus</Status>
        )}
      </div>
    );
  if (!token)
    return (
      <Entry
        config={config}
        enter={(t) => {
          sessionStorage.setItem('orch_token', t);
          setToken(t);
          setError('');
        }}
        error={error}
      />
    );
  return (
    <Workspace
      key={token}
      config={config}
      token={token}
      leave={(message = '') => {
        setToken('');
        setError(message);
        sessionStorage.removeItem('orch_token');
        if (!message) signOut(config);
      }}
    />
  );
}

type CustomerCard =
  | { kind: 'workflow'; step: string; title: string; review: boolean }
  | { kind: 'desktop' }
  | { kind: 'report'; report: Record<string, unknown> }
  | { kind: 'removal' }
  | { kind: 'failure'; step: string; message: string }
  | { kind: 'error'; message: string };

function Workspace({
  config,
  token,
  leave,
}: {
  config: Config;
  token: string;
  leave: (message?: string) => void;
}) {
  const claims = useMemo(() => parseJwtPayload(token), [token]);
  const operator = String(claims?.['cognito:groups'] ?? '')
    .replace(/[\[\]"]/g, '')
    .split(/[\s,]+/)
    .includes(config.operatorGroup ?? 'orch-operators');
  const [customers, setCustomers] = useState<UiCustomerRecord[]>([]);
  const [run, setRun] = useState<UiRunRecord | null>(null);
  const [desktop, setDesktop] = useState<UiDesktopToken | null>(null);
  const [desktopVisible,setDesktopVisible]=useState(false);
  const [latestRequest,setLatestRequest]=useState(0);
  const [desktopFocus,setDesktopFocus]=useState(0);
  const [desktopId,setDesktopId]=useState<string|null>(null);
  const {records:customerCards,append:appendCustomerCard}=useTimeline<CustomerCard>('customer');
  const [workflowCardId,setWorkflowCardId]=useState<string|null>(null);
  const manualFormStep=useRef<string|null>(null);
  const [exitId,setExitId]=useState<string|null>(null);
  const [error, setError] = useState('');
  const [action, setAction] = useState('');
  const [thinking, setThinking] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [showExit, setShowExit] = useState(false);
  const [removal, setRemoval] = useState<UiRemoval | null>(null);
  const [note, setNote] = useState('');
  const [formDraft, setFormDraft] = useState<{step:string;values:Record<string,string|boolean>} | null>(null);
  const [emailIntro, setEmailIntro] = useState<string|null>(null);
  const [choiceGuide,setChoiceGuide]=useState<{step:string;field:string;recommendation?:string}|null>(null);
  const promptRef=useRef<{key:string;text:string}|undefined>(undefined);
  const active = useRef(true);
  const version = useRef(0);
  const client = useMemo(() => new OrchApiClient(config.endpointUrl, token, setDesktop), [config, token]);
  const owner = !operator ? customers[0] : undefined;
  const waiting = run?.waiting_for;
  const form = waiting?.wants==='form' ? waiting.form : null;
  const draft = waiting && formDraft?.step===waiting.step ? formDraft.values : {};
  const field = form ? nextField(form,draft) : undefined;
  const askingEmailIntro = !!(form?.id==='own-gmail' && field?.kind==='email' && form.button?.opens==='address' && emailIntro!==waiting?.step);
  const guideKind=form&&field?officeGuide(form,field):null;
  const guided=!!(guideKind&&waiting&&field&&choiceGuide?.step===waiting.step&&choiceGuide.field===field.id);
  const recommended=guided?field?.choices?.find(c=>c.id===choiceGuide?.recommendation):undefined;
  const formQuestion = form ? field ? askingEmailIntro ? 'Do you already have your own Gmail address?' : recommended ? `Would you like ${recommended.label}?` : guided ? guideKind==='size'?'What will you mainly use your computer for?':'Where is your business located?' : question(form,field) : 'Great! Review your answers and send the form.' : '';
  const working = run?.status === 'working';
  const ready = officeIsReady(owner,run);
  const busy = !!action;
  const canRemove = !!owner && owner.status !== 'left' && owner.status !== 'leaving' &&
    owner.office.state !== 'none' && owner.office.state !== 'removed' && !working;
  const guidance = waiting?.says ??
    (owner?.status === 'leaving' ? 'Follow the removal instructions. Keep your AWS access until the machine is removed.' :
     owner?.status === 'left' ? 'Your office has been removed. Existing backups stay in your AWS account.' :
     run?.status === 'failed' ? 'The previous step could not finish. Select Continue setup in this conversation to retry safely.' :
     working ? 'Your setup is running. You do not need to enter anything right now.' :
     ready ? 'Your office is ready. Select Open my office at the top whenever you want to work.' :
     run?.status === 'finished' ? 'Your setup is complete.' : 'Your setup will appear when your invitation is loaded.');
  const nextInstruction = waiting?.wants === 'form' ?
    formQuestion :
    waiting?.wants === 'yes' ? 'Review the approval card below. Choose Yes only if you want AWS to create and bill for the machine.' :
    guidance;
  const current =
    run?.steps.find((s) => s.status === 'waiting' || s.status === 'working') ??
    run?.steps.find((s) => s.status === 'failed');
  const activeWorkflow=customerCards.find(record=>record.id===workflowCardId)?.value;
  useEffect(()=>{
    if(operator||!waiting||owner?.status==='left'||owner?.status==='leaving'){
      if(workflowCardId)setWorkflowCardId(null);
      manualFormStep.current=null;
      return;
    }
    const review=waiting.wants==='yes'||!!form&&!field;
    const same=activeWorkflow?.kind==='workflow'&&activeWorkflow.step===waiting.step;
    if(same&&(activeWorkflow.review||!review||manualFormStep.current===waiting.step))return;
    setWorkflowCardId(appendCustomerCard({kind:'workflow',step:waiting.step,title:current?.name??(form?.id||'Approval'),review}));
  },[operator,waiting,owner?.status,workflowCardId,activeWorkflow,form,field,current?.name,appendCustomerCard]);
  const lastFailure=useRef('');
  useEffect(()=>{
    const key=!operator&&run?.status==='failed'&&current?`${current.id}:${current.failure??''}`:'';
    if(key&&key!==lastFailure.current)appendCustomerCard({kind:'failure',step:current!.id,message:current!.failure??'The last step failed.'},'Setup needs attention.');
    lastFailure.current=key;
  },[operator,run?.status,current,appendCustomerCard]);
  const lastError=useRef('');
  useEffect(()=>{
    if(error&&error!==lastError.current)appendCustomerCard({kind:'error',message:error});
    lastError.current=error;
  },[error,appendCustomerCard]);
  const completed = run?.steps.filter((s) => s.status === 'done').length ?? 0;
  const title = operator
    ? 'Customer operations'
    : ready
      ? 'Your cloud office'
      : owner?.status === 'left'
        ? 'Office removed'
        : owner?.status === 'leaving'
          ? 'Leaving your office'
          : 'Office setup';
  const stepHelp = guidance;
  const suggestions = operator ? ['Show all customers', 'Invite a customer', 'Check customer status'] :
    form ? field ? askingEmailIntro ? ['Yes, I have one','No','Help me'] : recommended ? ['Yes, choose this','Show other options'] : guided ? (guideKind==='size'?['Emails and browsing','Business applications','Heavy workloads','Show other options']:['India','United States','Europe','Show other options']) : quickReplies(field).map(v=>v==='Help me'&&guideKind?'Help me choose':v) : ['How do I change an answer?'] :
    waiting?.wants==='yes' ? ['What will this cost?','Not now'] : working ? [] :
    ready ? (desktopVisible ? ['How do backups work?', 'View my office report'] : ['How do backups work?']) :
    ['What do I do next?', 'Can I come back later?', 'How much does this cost?'];
  const refresh = useCallback(async () => {
    const n = ++version.current;
    const { customers: list } = await client.listCustomers();
    const next = !operator && list[0] && list[0].run_status ? await client.getRun(list[0].customer_guid) : null;
    if (!active.current || n !== version.current) return;
    setCustomers(list);
    setRun(next);
    setLoaded(true);
  }, [client, operator]);
  const operatorChat = useOperatorConversation(client, customers, refresh, !!config.demo);
  const actionLock = useRef(false);
  useEffect(() => {
    active.current = true;
    void refresh().catch((e) => {
      if (active.current) {
        setError(e.message);
        setLoaded(true);
      }
    });
    return () => {
      active.current = false;
    };
  }, [refresh]);
  useEffect(() => {
    if (!claims?.exp) return;
    const until = Number(claims.exp) * 1000 - Date.now();
    const timer = setTimeout(() => leave('Your session ended. Sign in to continue.'), Math.max(0, until));
    return () => clearTimeout(timer);
  }, [claims, leave]);
  useEffect(() => {
    if (!working || action) return;
    let stopped = false;
    let timer: number;
    const update = async () => {
      try {
        await refresh();
        setError('');
      } catch (e) {
        setError('Reconnecting to your office…');
      }
      if (!stopped) timer = window.setTimeout(update, 4500);
    };
    timer = window.setTimeout(update, 1800);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [working, refresh, action]);
  async function perform(label: string, fn: () => Promise<void>) {
    if (actionLock.current) return false;
    actionLock.current = true;
    setAction(label);
    setError('');
    setNote('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Please try again.');
      return false;
    } finally {
      actionLock.current = false;
      setAction('');
    }
    return true;
  }
  async function open(reconnect=false) {
    if (!owner || !ready || actionLock.current) return false;
    const ok=desktop&&!reconnect ? true : await perform('Opening your desktop', async () =>
      setDesktop(await client.getDesktop(owner.customer_guid)),
    );
    if(ok){
      if(!desktopId)setDesktopId(appendCustomerCard({kind:'desktop'}));
      setDesktopVisible(true);setDesktopFocus(n=>n+1);
    }
    return ok;
  }
  useEffect(()=>{
    if(!ready){setDesktopVisible(false);if(desktop)setDesktop(null);if(desktopId)setDesktopId(null);}
  },[ready,desktop,desktopId]);
  async function readReport(announce=false) {
    if(!owner)return false;
    return perform('Reading office report',async()=>{
      const report=await client.getReport(owner.customer_guid);
      appendCustomerCard({kind:'report',report},announce?'Here is your current office report.':undefined);
    });
  }
  function requestRemoval(announce=false) {
    if(!canRemove)return;
    if(!showExit){
      setExitId(appendCustomerCard({kind:'removal'},announce?'Review these details before removing your office.':undefined));
      setShowExit(true);
    }
  }
  async function answer(answers: Record<string, string | boolean> | null, yes: boolean | null) {
    if (!owner || !waiting) return;
    await perform(yes ? 'Starting your office' : 'Saving your response', async () => {
      const updated = await client.answerStep(owner.customer_guid, { step: waiting.step, answers, yes });
      setRun(updated);
      if (answers) {setFormDraft(null);setEmailIntro(null);setChoiceGuide(null);setWorkflowCardId(null);manualFormStep.current=null;}
      if (yes === false) setNote('No machine was created. Continue whenever you’re ready.');
      await refresh();
    });
  }
  async function remove() {
    if (!owner) return;
    await perform('Checking removal progress', async () => {
      const next = await client.removeOffice(owner.customer_guid);
      setRemoval(next);
      setDesktop(null);
      setDesktopVisible(false);
      await refresh();
    });
  }

  const removalPending = removal?.steps.some((s) => s.status === 'working');
  useEffect(() => {
    if (owner?.status === 'leaving' && !removal && !action){
      if(!exitId)setExitId(appendCustomerCard({kind:'removal'}));
      void remove();
    }
  // The prior confirmed removal is already durable; only recover its status.
  }, [owner?.status, removal]);
  useEffect(() => {
    if (!removalPending || action || !owner || error) return;
    const timer = setTimeout(() => void remove(), 61000);
    return () => clearTimeout(timer);
  }, [removalPending, action, owner, error]);
  async function resolveTurn({ messages }:ChatModelRunOptions) {
      const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
      try {
        const last =
          messages
            .at(-1)
            ?.content.map((p) => (p.type === 'text' ? p.text : ''))
            .join(' ') ?? '';
        // Only explicit, affirmative commands can invoke a control. Chat never consents to a charge.
        if (looksSensitive(last)) return text('Please do not share passwords, API keys, authentication codes or payment details here. Use the official account page or the inline form.');
        if (operator) return text(await operatorChat.handle(last));
        // Private form answers are never passed to runModelTurn, even when the
        // same composer is used for both dialogue and form filling.
        if (form && waiting) {
          if(actionLock.current)return text('I am saving your previous answer. Please wait a moment.');
          const edit=correction(form,last);
          const target=edit?.field??field;
          const raw=edit?.value??last;
          let reply=target?parseReply(target,raw):null;
          if(!edit&&field&&guideKind){
            if(/^show other options[.!]?$/i.test(last.trim())){setChoiceGuide(null);return text('Of course. Here are the available choices.');}
            if(recommended&&/^(?:yes|yes,? choose this|okay|ok|sounds good)[.!]?$/i.test(last.trim()))reply={kind:'value',value:recommended.id};
            if(!recommended&&guided&&reply?.kind!=='value'&&reply?.kind!=='help'){
              const suggestedId=recommendOffice(guideKind,last);
              const suggested=field.choices?.find(c=>c.id===suggestedId);
              if(suggested){setChoiceGuide({step:waiting.step,field:field.id,recommendation:suggested.id});return text(guideKind==='size'?'Based on what you described, consider '+suggested.label+'. This is a starting suggestion, not a guarantee of performance. AWS free-plan accounts can only choose Low.':'From the available locations, I suggest '+suggested.label+'.');}
            }
            if(reply?.kind==='help'&&/\b(?:help me choose|don.t know|no idea|not sure|which (?:one|size|region)|recommend|confused)\b/i.test(last)){
              setChoiceGuide({step:waiting.step,field:field.id});return text('No problem. Let me help you choose.');
            }
            if(recommended&&/^(?:no|not now|not that one)[.!]?$/i.test(last.trim())){setChoiceGuide(null);return text('Of course. Choose another option.');}
          }
          if(askingEmailIntro&&!edit&&reply?.kind!=='value'){
            if(/^(?:yes|yeah|yep|okay|ok|i have one|yes,? i have one|i already have one)[.!]?$/i.test(last.trim())){
              setEmailIntro(waiting.step);return text('Great!');
            }
            if(/^(?:no|not yet|no,? i don.t)[.!]?$/i.test(last.trim()))return text('No problem. Use the sign-up link in the form, create your own account, then come back and tell me your address.');
          }
          if(target && reply?.kind==='value'){
            const problem=validateUiField(target,reply.value);
            if(problem)return text(problem+' Please try again.');
            manualFormStep.current=null;
            setEmailIntro(waiting.step);
            setChoiceGuide(null);
            setFormDraft({step:waiting.step,values:{...draft,[target.id]:reply.value}});
            return text(edit?'I have updated that answer.':'Got it!');
          }
          if(target && reply?.kind==='negative'){
            if(!target.required){setFormDraft({step:waiting.step,values:{...draft,[target.id]:false}});return text('Understood.');}
            return text('No problem. We will wait until you can confirm. '+helpFor(form,target));
          }
          if(target && reply?.kind==='ack')return text('Okay. '+(target.kind==='yes'?'Please answer Yes or No so I know whether that is true.':'Please tell me your answer.'));
          if(/\b(?:come back later|return later|pause|leave and return)\b/i.test(last))return text('Yes. Your completed steps are saved. You can sign in again and return to this form.');
          if(!target)return text('You can edit any answer in the review form, or type “change [question] to [answer]”. Use the form button when everything is correct.');
          // Billing and general cloud questions are handled by the existing
          // canonical help path. Other confusion is answered from this field's
          // metadata, then the same question remains active.
          if(reply?.kind==='help' && !/\b(?:cost|bill|price|payment|charge|backup|why.*own.*aws)\b/i.test(last)){
            const explanation=helpFor(form,target);
            if(!config.demo?.offline && config.litellmEndpoint && (config.litellmAuthMode==='cognito'||config.testMode)){
              try{
                const clarified=await runModelTurn({
                  ...(config.litellmAuthMode==='cognito'&&!config.demo&&!config.testMode?{apiKey:token}:{}),
                  allowLocal:!!config.demo||!!config.testMode,litellmEndpoint:config.litellmEndpoint,model:config.litellmModel??'gpt-4o-mini',tools:[],orchClient:client,timeoutMs:7000,
                  messages:[{role:'system',content:'Explain the form question in one short, simple sentence. Do not change its meaning, request secrets, claim submission or invent options. This is template metadata, not an answer.'},{role:'user',content:JSON.stringify({label:target.label,kind:target.kind,help:target.help,choices:target.choices?.map(c=>c.label)??[]})}]
                });
                if(clarified.length<=350&&!looksSensitive(clarified)&&!/\b(?:submitted|submission noted|successfully created)\b/i.test(clarified))return text(explanation+'\n\n'+clarified);
              }catch{/* the template-derived explanation is always available */}
            }
            return text(explanation);
          }
          if(reply?.kind!=='help' && !modelTopic(last))return text('I did not catch that. '+helpFor(form,target));
        }
        if(waiting?.wants==='yes'){
          if(/^(?:no|not now|not yet|no thanks)[.!]?$/i.test(last.trim())){await answer(null,false);return text('No machine was created. We can continue when you are ready.');}
          if(/^(?:yes|yes,? create (?:my|the) office|okay|ok|go ahead)[.!]?$/i.test(last.trim()))return text('Please review the AWS billing approval card and press the Yes button to create your office.');
        }
        // Explicit read-only request; the result stays local, not in the model context.
        if (/^(?:please\s+)?(?:view|show|give me|get)\s+(?:my\s+|the\s+)?(?:office\s+)?report[.!]?$/i.test(last.trim()) && owner) {
          const ok=await readReport();
          return text(ok?'Here is your current office report.':'I could not retrieve the report. Please retry.');
        }
        const negative = /\b(?:not|never|don't|do not|without|cancel|stop)\b/i.test(last);
        if (!negative && /^(?:please\s+)?(?:remove|delete|leave)\s+(?:my\s+|the\s+|this\s+)?(?:office|desktop)(?:\s+please)?[.!]?$/i.test(last.trim()) && canRemove) {
          requestRemoval();
              return text(
            'Please review the removal details and confirm below. Your existing backups stay in AWS.',
          );
        }
        if (!negative && /^(?:(?:please|can you|could you|would you|i want (?:you )?to|i'd like to|let me)\s+)?(?:open|launch|show)\s+(?:my\s+|the\s+)?(?:office|desktop)(?:\s+(?:for me|please|now))?[.!?]?$/i.test(last.trim()) && ready) {
              const ok = await open();
          return text(ok ? 'You can reopen your office any time using Open my office above.' : 'I could not open your desktop. Please retry using Open my office.');
        }
        if (!operator && /\b(next|step|what (?:do|should) i|continue|how (?:do|can) i|setup progress)\b/i.test(last) && !/\b(cost|bill|price|pay|backup)\b/i.test(last)) {
          await new Promise(r => setTimeout(r, 450));
          return text(stepHelp + (nextInstruction !== guidance ? '\n\n' + nextInstruction : ''));
        }
        if (/come back later|return later|pause|leave and return/i.test(last))
          return text('Yes. Your completed steps are saved. Sign out and return with the same invited account to continue setup.');
        if (config.demo?.offline) {
          await new Promise((r) => setTimeout(r, 900));
          if (/backup/i.test(last))
            return text(
              'Your office uses nightly backups. The retention period is seven days. Existing snapshots stay in your AWS account when you leave.',
            );
          if (/why.*(?:own|aws).*account/i.test(last))
            return text('You own the AWS account so the machine and its AWS billing remain under your control. Follow the steps in this conversation to grant only the required access.');
          if (/cost|bill|pay|price/i.test(last))
            return text(
              'AWS bills your own account when you approve the machine. Low is the smallest option. No machine is created if you choose Not now.',
            );
          return text(
            stepHelp + (nextInstruction !== guidance ? '\n\n' + nextInstruction : ''),
          );
        }
        const topic = modelTopic(last);
        if (!topic) return text(stepHelp + (nextInstruction !== guidance ? '\n\n' + nextInstruction : ''));
        if (!config.demo && !(config.testMode && /^http:\/\/127\.0\.0\.1:\d+$/.test(config.litellmEndpoint)) && config.litellmAuthMode !== 'cognito')
          return text(stepHelp + '\n\nThe live assistant is not securely configured. You can still use the controls in this conversation.');
        const reply = await runModelTurn({
          ...(config.litellmAuthMode === 'cognito' && !config.demo && !config.testMode ? {apiKey:token, timeoutMs:18000} : {}),
          allowLocal: !!config.demo || !!config.testMode,
          litellmEndpoint: config.litellmEndpoint,
          model: config.litellmModel ?? 'gpt-4o-mini',
          tools: GENERATED_TOOLS,
          orchClient: client,
          messages: [
            {
              role: 'system',
              content:
                'Guide the user through Lotus Cloud Office. The current step is ' +
                (waiting?.step ?? title) + '. Completed steps: ' + completed + '/' + (run?.steps.length ?? 0) +
                '. Current state: ' + (run?.status ?? 'unknown') + '. Guide the customer using visible template controls. Forms already submitted: ' + (run?.steps.filter(s => s.kind === 'form' && s.status === 'done').length ?? 0) + '. Form submission data is not available to you. Never instruct the customer to repeat completed steps. Use the controls for changes and for all form input. A tool response requiring confirmation means no action occurred; explain the visible control to use. Never ask for credentials, codes, payment information or answers in chat. Do not claim an action succeeded without a confirmed result.',
            },
            {role:'user',content:topic},
          ],
        });
        return text(reply);
      } catch {
        return text(
          'I couldn’t reach the assistant. Your setup is saved. You can continue with the controls above.',
        );
      }
  }
  const adapter: ChatModelAdapter = {
    async *run(options) {
      const started=performance.now();
      setThinking(true);
      try {
        const result=await resolveTurn(options);
        if(!await waitForStream(Math.max(0,340-(performance.now()-started)),options.abortSignal))return;
        const nextPrompt=promptRef.current;
        const replyText=result.content.map(p=>p.text).join('');
        // Keep the next template question in the same streaming assistant turn,
        // rather than flashing a second completed question after the response.
        const value=nextPrompt&&!replyText.endsWith(nextPrompt.text)?replyText+'\n\n'+nextPrompt.text:replyText;
        const frames=window.matchMedia('(prefers-reduced-motion: reduce)').matches?[value]:responseFrames(value);
        for(const [index,frame] of frames.entries()){
          if(index>0&&!await waitForStream(34,options.abortSignal))return;
          if(options.abortSignal.aborted)return;
          yield {content:[{type:'text',text:frame}],...(index===frames.length-1&&nextPrompt?{metadata:{custom:{workflowPrompt:nextPrompt.key}}}:{})};
        }
      } finally {
        setThinking(false);
      }
    },
  };
  const saySteps = (run?.steps ?? []).filter(s => s.kind === 'say' && s.status === 'done').map(s => ({
    id:s.id, text:Object.entries(s.reports).filter(([key])=>key.startsWith('says_')).sort().map(([,value])=>value).join('')
  })).filter(s=>s.text);
  const sample =
    config.demo &&
    waiting?.form &&
    (
      {
        'own-gmail': 'Try maya.office@gmail.com',
        'grant-access': 'Try 111122223333 as the sample account',
        'own-aws-account': 'For this demo, use the sample account and simulated confirmations.',
      } as Record<string, string>
    )[waiting.form.id];
  const activity =
    action ||
    (thinking
      ? 'Thinking'
      : !loaded
        ? 'Loading your workspace'
        : removalPending
          ? 'Waiting for AWS to remove the machine'
          : working
            ? 'Working on ' + (current?.name ?? 'your office') + '…'
            : '');
  const activeInput = waiting ? <div className="inline-workflow-card">
{waiting?.wants === 'form' && waiting.form && <>
                {sample && <div className="hint">{sample}</div>}
                {current?.failure && <p className="orch-error">{current.failure}</p>}
                <DynamicFormCard key={waiting.step} form={waiting.form} demo={!!config.demo} accessGrantAddress={waiting.access_grant_address} submitting={busy||thinking} serverError={null} draft={draft} onDraftChange={values => {manualFormStep.current=waiting.step;setEmailIntro(waiting.step);setFormDraft({step: waiting.step, values});}} onSubmit={(values) => answer(values, null)} conversational reviewReady={!field} />
              </>}
              {waiting?.wants === 'yes' && <ConsentCard key={waiting.step} stepId={waiting.step} says={waiting.says} submitting={busy} note={note} onDecide={(yes) => answer(null, yes)} />}
  </div> : null;
  const timelineIntro=operator?[{id:'operator-welcome',text:'Welcome! Ask me to invite someone, find a customer, view an office report, or prepare a check, update or restart.'}]:[...saySteps,...(ready?[{id:'office-ready',text:'Your office is ready. Select the blue Open my office button at the top to use your cloud computer.'}]:owner?.status==='left'?[{id:'office-removed',text:'Your office has been removed. Existing backups remain in your AWS account.'}]:run?.status==='finished'&&owner?.status!=='leaving'?[{id:'workflow-finished',text:'Your setup is complete.'}]:[]),...(!owner&&loaded&&!error?[{id:'no-invitation',text:'There is no invitation for this account. Check which email received the invitation.'}]:[])];
  const timelinePrompt=owner&&waiting&&owner.status!=='left'&&owner.status!=='leaving'?(form?{key:[waiting.step,field?.id??'review',askingEmailIntro,guided,recommended?.id??'',formQuestion].join(':'),text:formQuestion}:waiting.wants==='yes'?{key:waiting.step+':consent',text:waiting.says}:undefined):undefined;
  promptRef.current=timelinePrompt;
  const messageCards=new Map<string,MessageCard>();
  for(const {id,value} of customerCards){
    switch(value.kind){
      case 'workflow': {
        const currentCard=id===workflowCardId&&waiting?.step===value.step&&owner?.status!=='left'&&owner?.status!=='leaving';
        const done=run?.steps.some(step=>step.id===value.step&&step.status==='done');
        messageCards.set(id,{node:currentCard?activeInput:<div className="archived-card" data-testid="historical-form-card"><b>{value.title}</b><span>{done?'Completed': 'Previous form'}</span></div>});
        break;
      }
      case 'desktop': {
        const currentCard=id===desktopId&&ready;
        messageCards.set(id,{hidden:!currentCard||!desktopVisible,node:currentCard?<DesktopViewerCard desktop={desktop} visible={desktopVisible} focusRequest={desktopFocus} loading={busy||thinking} canRemove={canRemove&&!showExit} onHideDesktop={()=>{setDesktopVisible(false);setLatestRequest(n=>n+1);}} onReconnect={async()=>{await open(true);}} onReport={()=>void readReport(true)} onRemove={()=>requestRemoval(true)}/>:null});
        break;
      }
      case 'report': {
        const report=value.report;
        messageCards.set(id,{node:<div className="orch-card" data-testid="office-report-card"><h2>Office report</h2><p>Status: {String(report.status??'Unknown')}</p><p>Machine: {String((report.machine as Record<string,unknown>|undefined)?.state??'Not verified')}</p><p>Backup: {String((report.backup as Record<string,unknown>|undefined)?.state??'Not verified')}</p>{typeof report.failure==='string'&&<p className="orch-error">{report.failure}</p>}<details><summary>View complete technical report</summary><pre className="orch-json-box">{JSON.stringify(report,null,2)}</pre></details></div>});
        break;
      }
      case 'removal': {
        messageCards.set(id,{node:id!==exitId?<div className="archived-card">Removal request cancelled.</div>:owner?.status==='left'?<div className="orch-card"><h2>Your office has been removed</h2><p>Existing backups remain in your AWS account.</p></div>:<><RemovalCard demo={!!config.demo} removal={removal} submitting={busy||thinking} error={null} onConfirmLeave={remove} onCancel={()=>{setShowExit(false);setExitId(null);}}/>{config.demo&&removal?.status==='leaving'&&<p className="hint">Demo access is revoked automatically. Press "Check access removed" after two seconds.</p>}</>});
        break;
      }
      case 'failure':
        messageCards.set(id,{node:<div className="orch-card"><p>{value.message}</p>{run?.status==='failed'&&current?.id===value.step&&owner&&customerCards.findLast(c=>c.value.kind==='failure')?.id===id?<button className="orch-btn orch-btn-primary" disabled={busy||thinking} onClick={()=>void perform('Restarting the failed step',async()=>{await client.continueRun(owner.customer_guid);await refresh();})}>Continue setup</button>:<small>Previous setup attempt</small>}</div>});
        break;
      case 'error':
        messageCards.set(id,{node:<div className="orch-error" role={error===value.message?'alert':undefined}>{value.message}{error===value.message&&customerCards.findLast(c=>c.value.kind==='error')?.id===id&&<button className="link" disabled={busy||thinking} onClick={()=>void perform('Refreshing',refresh)}>Retry</button>}</div>});
        break;
    }
  }
  for(const entry of operatorChat.entries)messageCards.set(entry.id,{node:operatorChat.render(entry.id)});
  const timelineEntries=operator?[...customerCards,...operatorChat.entries]:customerCards;
  return (
    <div className="shell">
      <header>
        <div className="brand">
          <Mark />
          Lotus <span>Cloud Office</span>
        </div>
        <div className="actions">
          {config.demo && <span className="pill">Local demo</span>}
          <span className="role">{operator ? 'Operator' : 'Customer'}</span>
          <button className="link" onClick={() => leave()} data-testid="sign-out-btn">
            {config.demo ? 'Switch view' : 'Sign out'}
          </button>
        </div>
      </header>
      <div className={'layout assistant-layout unified-layout' + (operator ? ' operator' : '')}>
        <aside>
          <span className="eyebrow">{operator ? 'WORKSPACE' : 'SETUP PROGRESS'}</span>
          <h2>{title}</h2>
          {operator ? (
            <>
              <div className="stats">
                {[
                  ['Customers', customers.length],
                  ['Setting up', customers.filter((c) => c.status === 'onboarding').length],
                  ['Ready', customers.filter((c) => c.status === 'ready').length],
                ].map(([label, value]) => (
                  <div key={label}>
                    <span>{label}</span>
                    <b>{value}</b>
                  </div>
                ))}
              </div>
            </>
          ) : (
            run && (
              <>
                <div className="progress-text">
                  <span>
                    {completed} of {run.steps.length} complete
                  </span>
                  <b>{Math.round((100 * completed) / run.steps.length)}%</b>
                </div>
                <progress aria-label="Office setup" max={run.steps.length} value={completed} />
                <ol className="step-rail" aria-label="Onboarding steps">
                  {run.steps.map((s, i) => (
                    <li key={s.id} className={s.status} aria-current={current === s ? 'step' : undefined}>
                      <span aria-label={`Step ${i + 1}${s.status === 'done' ? ', completed' : ''}`}>{s.status === 'done' ? '✓' : i + 1}</span>
                      <div className="step-label">{s.name}<small>{s.status === 'done' ? 'Completed' : s.status === 'waiting' ? 'Your action' : s.status === 'working' ? 'In progress' : s.status === 'failed' ? 'Needs attention' : 'Upcoming'}</small></div>
                    </li>
                  ))}
                </ol>
              </>
            )
          )}
          <div className="info">
            <b>{config.demo ? 'Practice workspace' : 'Your account, your control'}</b>
            <p>
              {config.demo
                ? 'This demo uses sample services. Changes reset when the server restarts.'
                : 'Your progress is saved. You can leave and return to the same step.'}
            </p>
          </div>
        </aside>
        <section className="conversation assistant-pane" aria-label="Assistant AI Chat">
          <div className="chat-heading">
            <div className="bot"><Mark /></div><div><b>Assistant AI Chat</b><small>{operator ? 'Customer operations' : current ? 'Step '+(run!.steps.indexOf(current)+1)+' of '+run!.steps.length : title}</small></div>
            {owner && <span className="status">{owner.status}</span>}
            {operator&&<button className="office-header-button" type="button" disabled={operatorChat.busy||thinking||!loaded} data-testid="header-invite-customer" onClick={()=>void operatorChat.startInvite()}>Invite customer</button>}
            {!operator && <button type="button" className="office-header-button" data-testid="header-open-office" aria-controls={desktopId?"cloud-desktop-card":undefined} aria-expanded={desktopVisible} title={!ready?'Available when setup is complete':'Open your cloud office'} disabled={!ready||busy||thinking} onClick={()=>void open()}>
              <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/></svg>
              <span>Open my office</span>
            </button>}
          </div>
          <Thread adapter={adapter} activity={activity} thinking={thinking} suggestions={operator ? operatorChat.suggestions??suggestions : suggestions} collecting={!!form} operator={operator} disabled={busy||!loaded||operatorChat.busy} intro={timelineIntro} prompt={timelinePrompt} entries={timelineEntries} cards={messageCards} latestRequest={latestRequest}/>
        </section>
      </div>
    </div>
  );
}

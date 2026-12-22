// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import type { UiCustomerRecord } from './orch-client';

export type OfficeAction = 'report' | 'status' | 'check' | 'update' | 'restart';
export type OperatorIntent =
  | { kind: 'list' }
  | { kind: 'templates' }
  | { kind: 'register' }
  | { kind: 'job-status' }
  | { kind: 'invite'; name: string; email: string; workflow: string }
  | { kind: 'office'; action: OfficeAction; candidates: UiCustomerRecord[] }
  | { kind: 'help' };

// No model sees this input. Resolve identity against the operator's authorized customer list.
export function operatorIntent(input: string, customers: UiCustomerRecord[]): OperatorIntent {
  const text = input.trim();
  if (!text || /\b(?:do not|don['’]t|never|cancel|stop|without|not to)\b/i.test(text)) return {kind:'help'};
  if (/\bregister\b.*\btemplate\b/i.test(text)) return {kind:'register'};
  if (/\b(?:list|show|view)\b.*\btemplates?\b/i.test(text)) return {kind:'templates'};
  if (/\b(?:job|last (?:check|update|restart))\b/i.test(text) && /\b(?:status|progress|refresh|result)\b/i.test(text)) return {kind:'job-status'};
  if (/\binvite\b/i.test(text)) {
    const email = text.match(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/)?.[0] ?? '';
    const workflow = text.match(/\bworkflow\s*[:=]?\s*([a-z][a-z0-9-]*)\b/i)?.[1] ?? 'cloud-office';
    let name = text.replace(/^.*?\binvite\s*/i,'').replace(/^(?:(?:a|the)\s+)?(?:new\s+)?customer(?:\s+named)?(?:\s+|$)/i,'');
    name = (email ? name.split(email)[0]! : name).replace(/\s*(?:with\s+(?:the\s+)?(?:email(?:\s+address)?)?|email(?:\s+address)?|at|,|:)\s*$/i,'').replace(/\s+to\s+(?:the\s+)?cloud office.*$/i,'').replace(/\s*[,;:]+$/,'').trim();
    if (/^(?:a|new|customer|someone|them)$/i.test(name)) name='';
    return {kind:'invite', name, email, workflow};
  }
  if (/\b(?:all|list|show)\b.*\bcustomers\b|^customers[.!]?$/i.test(text) && !/\b(?:report|check|update|restart)\b/i.test(text)) return {kind:'list'};
  const actions: OfficeAction[] = [];
  if (/\b(?:restart|reboot)\b/i.test(text)) actions.push('restart');
  if (/\b(?:update|upgrade|patch)\b/i.test(text)) actions.push('update');
  if (/\b(?:report|backup)\b/i.test(text)) actions.push('report');
  if (/\b(?:check|health|diagnos(?:e|tic))\b/i.test(text) && !/\b(?:progress|onboarding|status)\b/i.test(text)) actions.push('check');
  if (/\b(?:status|progress|onboarding|stands|where is)\b/i.test(text)) actions.push('status');
  const action=actions.length === 1 ? actions[0] : undefined;
  if (!action) return {kind:'help'};
  const lower=text.toLocaleLowerCase();
  const norm=(s:string)=>s.toLocaleLowerCase().trim();
  const words=(s:string)=>s.replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  const tokenMatch=(s:string)=>s.length > 0 && (' '+words(lower)+' ').includes(' '+words(s)+' ');
  const exact=customers.filter(c=>tokenMatch(norm(c.customer_guid)) || tokenMatch(norm(c.email)) || tokenMatch(norm(c.name)));
  const partial=customers.filter(c=>norm(c.name).split(/\s+/).some(n=>n.length>1 && tokenMatch(n)));
  return {kind:'office',action,candidates:exact.length ? exact : partial};
}

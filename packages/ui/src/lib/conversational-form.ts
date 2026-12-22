// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { validateUiField, type UiFormField, type UiFormTemplate } from './form-validator';

export type Answers = Record<string, string | boolean>;
export type Reply = { kind:'value'; value:string|boolean } | {kind:'help'|'unknown'|'negative'|'ack'};
const normal = (s:string) => s.toLowerCase().trim().replace(/[.!?]+$/,'').replace(/[’]/g,"'").replace(/\s+/g,' ');
const words = (s:string) => normal(s).replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const owns = (o:Answers,k:string) => Object.prototype.hasOwnProperty.call(o,k);

export function nextField(form:UiFormTemplate, answers:Answers):UiFormField|undefined {
  return form.fields.find(f => !owns(answers,f.id) || validateUiField(f,answers[f.id])!==null);
}

// Friendly wording for the supplied labels; all other valid templates use their
// own label and kind, without a per-form component or new schema fields.
export function question(form:UiFormTemplate, field:UiFormField):string {
  const known:Record<string,string>={
    'own-gmail/address':'What is your Gmail address?',
    'own-gmail/mine':'Is this an email account you made yourself, and are you the only one who knows its password?',
    'own-aws-account/ready':'Has AWS confirmed your account is ready?',
    'own-aws-account/mine':'Is this your own AWS account, which AWS bills directly?',
    'grant-access/account':'What is your 12-digit AWS account number?',
    'grant-access/done':'Does AWS show CREATE_COMPLETE?',
    'choose-office/size':'How powerful should your office computer be?',
    'choose-office/region':'Where should your computer run?',
  };
  const key=form.id+'/'+field.id;
  const hint=known[key];
  const original:Record<string,string>={
    'own-gmail/address':'Your Gmail address',
    'own-gmail/mine':'I made this address myself, and only I know its password',
    'own-aws-account/ready':'AWS says my account is ready',
    'own-aws-account/mine':'This account is mine, and AWS bills me for it',
    'grant-access/account':'Your AWS account number',
    'grant-access/done':'AWS shows CREATE_COMPLETE',
    'choose-office/size':'Size','choose-office/region':'Where it runs',
  };
  // Special wording is safe only if both id and field kind match the supplied template.
  const expected:Record<string,string>={address:'email',mine:'yes',ready:'yes',account:'digits',done:'yes',size:'choice',region:'choice'};
  if(hint && original[key]===field.label && expected[field.id]===field.kind)return hint;
  const label=field.label.trim().replace(/[.?!]+$/,'');
  if(field.label.trim().endsWith('?'))return field.label.trim();
  if(field.kind==='yes')return 'Can you confirm: '+label+'?';
  if(field.kind==='choice')return 'Which option for '+label.toLowerCase()+' works for you?';
  return 'Please tell me: '+label+'.';
}

export function quickReplies(field:UiFormField):string[] {
  const answers=field.kind==='yes'?['Yes','No']:field.kind==='choice'?(field.choices??[]).map(c=>c.label):[];
  return [...answers,...(!field.required?['Skip']:[]),'Help me'];
}

export function helpFor(form:UiFormTemplate,field:UiFormField):string {
  if(officeGuide(form,field)==='size')return 'A smaller computer usually costs less. For email and browsing, consider Low. For more demanding work, compare Medium and High. AWS free-plan accounts can only choose Low. Choose what suits your work.';
  if(officeGuide(form,field)==='region')return 'Choose the available location nearest to your business. Mumbai is in India, North Virginia is in the US, and Ireland is in Europe.';
  if(form.id==='own-gmail'&&field.kind==='email')return 'Use an address ending in @gmail.com that belongs to you. If you do not have one, open Google using the button below. Never send your password.';
  if(form.id==='own-aws-account')return 'AWS provides your online computer. Open the AWS sign-up page if you have not created your own account. Wait until AWS confirms it is ready.';
  if(form.id==='grant-access')return field.kind==='digits'?'Your AWS account number has 12 digits. In AWS, open the account menu by your name.':'Open the AWS page using the button, review the access, and wait for AWS to show CREATE_COMPLETE before confirming.';
  const format=field.kind==='choice'?'Choose one of the options shown.':field.kind==='yes'?'Say Yes only if that statement is true.':field.kind==='email'?'Enter a valid email address.':field.kind==='digits'?'Enter the digits requested, without spaces.':'Type your answer in the chat.';
  return [field.help,format].filter(Boolean).join(' ');
}

export function parseReply(field:UiFormField, raw:string):Reply {
  const input=raw.trim(), s=normal(input);
  if(!input)return {kind:'unknown'};
  if(!field.required && s==='skip')return {kind:'value',value:field.kind==='yes'?false:''};
  if(/\?|^(?:what|why|how|which|where|when|can you|could you|explain|help|tell me more|please explain|i (?:don.t|do not) (?:know|understand)|i can.t understand|i have no idea|i.m confused|not sure|i.m not sure)\b/i.test(input))return {kind:'help'};
  if(/^(?:ok(?:ay)?|alright|sure|got it|understood|thanks|thank you)$/.test(s))return {kind:'ack'};
  if(field.kind==='yes'){
    if(/^(?:no|nope|not yet|not now|i (?:do not|don't|haven't|have not)|it (?:is not|isn't))\b/.test(s))return {kind:'negative'};
    if(/^(?:yes|yep|yeah|y|i have|i do|it is|done|confirmed|create_complete)(?:\s*,?\s*(?:i have one|i have|i do|it is|it is mine|it is ready|it is done|it is complete|i own it|i understand|please))?$/.test(s))return {kind:'value',value:true};
    return {kind:'unknown'};
  }
  if(field.kind==='choice'){
    if(/\b(?:not|don't|never|without|or|instead of|rather than)\b/i.test(input))return {kind:'unknown'};
    const clean=words(input.replace(/^(?:please\s+)?(?:i (?:want|prefer|choose|need|would like)|give me|select|choose|use)\s+(?:the\s+)?/i,'')).replace(/\b(two|four|eight|sixteen|thirty two)\b/g,v=>({two:'2',four:'4',eight:'8',sixteen:'16','thirty two':'32'}[v]??v));
    const choices=field.choices??[];
    const exact=choices.filter(c=>clean===words(c.id)||clean===words(c.label));
    if(exact.length===1)return {kind:'value',value:exact[0]!.id};
    // Numeric hardware wording is resolved only against the choices offered by this field.
    const numbers=(v:string)=>v.match(/\d+/g)?.join(' ')??'';
    const numeric=numbers(clean);
    const matches=choices.filter(c=>{
      const label=words(c.label), id=words(c.id), prefix=words(c.label.split(':')[0]!);
      const phrase=(v:string)=>v.length>0&&(' '+clean+' ').includes(' '+v+' ');
      return phrase(label)||phrase(id)||phrase(prefix)||(numeric.split(' ').length>=2&&numeric===numbers(label));
    });
    return matches.length===1?{kind:'value',value:matches[0]!.id}:{kind:'unknown'};
  }
  if(field.kind==='email'){
    const matches=input.match(/[^\s<>@,;]+@[^\s<>@,;]+\.[a-z]{2,}/gi)??[];
    if(matches.length===1)return {kind:'value',value:matches[0]!};
    return {kind:'unknown'};
  }
  if(field.kind==='digits'){
    const matches=input.match(/\b\d+\b/g)??[];
    if(matches.length!==1)return {kind:'unknown'};
    return {kind:'value',value:matches[0]!};
  }
  return {kind:'value',value:input.replace(/^(?:my .+? is|it is|it’s)\s+/i,'')};
}

export function correction(form:UiFormTemplate,raw:string):{field:UiFormField;value:string}|undefined {
  const m=raw.trim().match(/^(?:please\s+)?(?:change|edit|correct)\s+(?:my\s+|the\s+)?(.+?)\s+to\s+(.+)$/i);
  if(!m)return undefined;
  const target=words(m[1]!);
  const matching=form.fields.filter(f=>target===words(f.id)||target===words(f.label)||words(f.label).endsWith(' '+target));
  return matching.length===1?{field:matching[0]!,value:m[2]!}:undefined;
}

// Optional guidance for the supplied office form, not extra template fields.
// A changed set of choices falls back to the generic renderer.
export function officeGuide(form:UiFormTemplate,field:UiFormField):'size'|'region'|null {
  if(form.id!=='choose-office'||field.kind!=='choice')return null;
  const choices=field.choices??[];
  if(field.id==='size'&&choices.length===3&&['low','medium','high'].every(id=>choices.some(c=>c.id===id)))return 'size';
  if(field.id==='region'&&choices.length===3&&['ap-south-1','us-east-1','eu-west-1'].every(id=>choices.some(c=>c.id===id)))return 'region';
  return null;
}
export function recommendOffice(kind:'size'|'region',input:string):string|null {
  if(/\b(?:not|don't|never|without|or|instead of|rather than)\b/i.test(input))return null;
  const s=normal(input);
  if(kind==='size'){
    if(/\b(?:heavy workloads|video editing|large data|many applications)\b/.test(s))return 'high';
    if(/\b(?:business applications|many browser tabs|multitasking|standard workload)\b/.test(s))return 'medium';
    if(/\b(?:email|emails|browsing|orders|whatsapp|basic work|spreadsheet|excel|small shop|dosa|masala)\b/.test(s))return 'low';
  }else{
    if(/\b(?:india|mumbai|dehradun|delhi|bangalore|bengaluru|chennai|kolkata|hyderabad)\b/.test(s))return 'ap-south-1';
    if(/\b(?:north virginia|united states|usa|us)\b/.test(s))return 'us-east-1';
    if(/\b(?:ireland|europe|uk|united kingdom)\b/.test(s))return 'eu-west-1';
  }
  return null;
}

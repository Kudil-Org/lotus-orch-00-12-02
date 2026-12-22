// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import {describe,expect,it} from 'vitest';
import {correction,helpFor,nextField,officeGuide,parseReply,question,quickReplies,recommendOffice} from '../../packages/ui/src/lib/conversational-form';
import {validateUiField,type UiFormField,type UiFormTemplate} from '../../packages/ui/src/lib/form-validator';

const field=(id:string,kind:UiFormField['kind'],extra:Partial<UiFormField>={}):UiFormField=>({id,kind,label:id,required:true,help:null,pattern:null,choices:null,...extra});
const email=field('email','email',{label:'Business email'});
const own=field('own','yes',{label:'I own this account'});
const digits=field('account','digits',{pattern:'^[0-9]{12}$'});
const size=field('size','choice',{choices:[{id:'low',label:'Low: 2 processors and 8 GB'},{id:'medium',label:'Medium: 4 processors and 16 GB'},{id:'high',label:'High: 8 processors and 32 GB'}]});
const region=field('region','choice',{choices:[{id:'ap-south-1',label:'Mumbai'},{id:'eu-west-1',label:'Ireland'}]});
const form:UiFormTemplate={schema_version:'1.0.0',id:'new-business',title:'New business',intro:'Tell us about your business',button:null,fields:[email,own,digits,size,region],send_label:'Save'};

describe('template-driven private dialogue',()=>{
  it('walks arbitrary fields in schema order and waits for mandatory confirmation',()=>{
    expect(nextField(form,{})).toBe(email);
    expect(nextField(form,{email:'test@example.test'})).toBe(own);
    expect(nextField(form,{email:'test@example.test',own:false})).toBe(own);
    expect(nextField(form,{email:'test@example.test',own:true,account:'12345678901'})).toBe(digits);
    expect(nextField(form,{email:'test@example.test',own:true,account:'111122223333',size:'medium',region:'ap-south-1'})).toBeUndefined();
  });
  it('uses the new template labels and exact choices',()=>{
    expect(question(form,email)).toContain('Business email');
    expect(quickReplies(region)).toEqual(['Mumbai','Ireland','Help me']);
    expect(helpFor(form,email)).toContain('valid email');
  });
  it('accepts a typed email and refuses to interpret a question as an answer',()=>{
    expect(parseReply(email,'My email is customer@example.test')).toEqual({kind:'value',value:'customer@example.test'});
    expect(parseReply(email,'Which email should I give?')).toEqual({kind:'help'});
    expect(parseReply(email,'okay')).toEqual({kind:'ack'});
    expect(parseReply(email,'a@example.test or b@example.test')).toEqual({kind:'unknown'});
  });
  it('does not interpret acknowledgements or negative responses as attestations',()=>{
    expect(parseReply(own,'yes')).toEqual({kind:'value',value:true});
    expect(parseReply(own,'okay')).toEqual({kind:'ack'});
    expect(parseReply(own,'not yet')).toEqual({kind:'negative'});
    expect(parseReply(own,'yes but I am not the owner')).toEqual({kind:'unknown'});
  });
  it('resolves hardware phrasing and rejects unsupported or ambiguous sizes',()=>{
    expect(parseReply(size,'I want four processors and 16 GB')).toEqual({kind:'value',value:'medium'});
    expect(parseReply(size,'2 processors and 8 GB')).toEqual({kind:'value',value:'low'});
    expect(parseReply(size,'not high')).toEqual({kind:'unknown'});
    expect(parseReply(size,'medium or high')).toEqual({kind:'unknown'});
    expect(parseReply(size,'12 processors and 64 GB')).toEqual({kind:'unknown'});
  });
  it('validates digits and supports direct corrections and optional fields',()=>{
    expect(parseReply(digits,'My number is 12345678901')).toEqual({kind:'value',value:'12345678901'});
    expect(validateUiField(digits,'12345678901')).not.toBeNull();
    expect(correction(form,'change region to Mumbai')).toEqual({field:region,value:'Mumbai'});
    expect(parseReply({...own,required:false},'Skip')).toEqual({kind:'value',value:false});
  });
  it('offers guidance only for the supported office menu and never creates a choice',()=>{
    const office={...form,id:'choose-office'};
    expect(officeGuide(office,size)).toBe('size');
    expect(officeGuide(form,size)).toBeNull();
    expect(officeGuide(office,{...size,choices:[{id:'tiny',label:'Tiny'}]})).toBeNull();
    expect(recommendOffice('size','I run a dosa shop and use email')).toBe('low');
    expect(recommendOffice('region','I live in India, Dehradun')).toBe('ap-south-1');
    expect(recommendOffice('region','I live in Antarctica')).toBeNull();
    expect(recommendOffice('size','I do not use email')).toBeNull();
  });
});

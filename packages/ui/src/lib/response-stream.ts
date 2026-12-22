// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

// Local answers and buffered model replies use the same cancellable presentation
// stream. This does not pretend that a buffered provider response is network SSE.
export function waitForStream(ms:number,signal:AbortSignal):Promise<boolean>{
  if(signal.aborted)return Promise.resolve(false);
  return new Promise(resolve=>{
    const finish=(ok:boolean)=>{clearTimeout(timer);signal.removeEventListener('abort',abort);resolve(ok);};
    const abort=()=>finish(false);
    const timer=setTimeout(()=>finish(true),Math.max(0,ms));
    signal.addEventListener('abort',abort,{once:true});
  });
}

export function responseFrames(text:string):string[]{
  const chars=Array.from(text);
  if(!chars.length)return [''];
  const stride=Math.max(4,Math.ceil(chars.length/46));
  const frames:string[]=[];
  for(let end=stride;end<chars.length;end+=stride)frames.push(chars.slice(0,end).join(''));
  frames.push(text);
  return frames;
}

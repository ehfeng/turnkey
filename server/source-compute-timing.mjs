// Private job-creation response only. Keep operational timing out of the
// compiler's JSON protocol and never copy arbitrary header fields into logs.
const header='X-Turnkey-Compute-Timing';

export function withComputeTiming(response,{computeState,computePrewarm,computeWaitMs,computeStartupMs}) {
  const result=new Response(response.body,response);
  const fields=['v1',computeState,Number(computePrewarm),computeWaitMs];
  if(computeStartupMs!==undefined) fields.push(computeStartupMs);
  result.headers.set(header,fields.join(';'));
  return result;
}

export function computeTiming(response) {
  const value=response?.headers?.get?.(header);
  if(!value) return {};
  const match=/^v1;(cold|reused|join|ready);([01]);(\d{1,7})(?:;(\d{1,7}))?$/.exec(value);
  if(!match) return {};
  const [,computeState,prewarm,wait,startup]=match;
  const computePrewarm=prewarm==='1';
  if(Number(wait)>3_600_000 || Number(startup)>3_600_000 ||
     (computeState==='cold' && (computePrewarm || startup===undefined)) ||
     (computeState==='reused' && (computePrewarm || startup!==undefined)) ||
     (computeState==='ready' && !computePrewarm && startup!==undefined)) return {};
  return {computeState,computePrewarm,computeWaitMs:Number(wait),
    ...(startup===undefined?{}:{computeStartupMs:Number(startup)})};
}

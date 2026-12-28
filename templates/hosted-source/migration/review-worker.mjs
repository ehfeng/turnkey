import {rejectHostedRequest} from 'turnkey/hosted-request';
// Optional isolated, read-only staging site. Automation provides a short-lived
// Secure, HttpOnly __Host-turnkey-review cookie minted by a trusted operator.
// A project API cookie, account token or membership grant is never sent to the browser.
export default {
  async fetch(request,env) {
    const blocked=rejectHostedRequest(request);
    if (blocked) return blocked;
    const url=new URL(request.url);
    const missing=()=>new Response(null,{status:404,headers:{'Cache-Control':'no-store'}});
    if(url.origin!==env.REVIEW_ORIGIN || !['GET','HEAD'].includes(request.method) || request.headers.has('Upgrade')) return missing();
    const value=(request.headers.get('Cookie')??'').split(';').map(x=>x.trim()).find(x=>x.startsWith('__Host-turnkey-review='))?.slice('__Host-turnkey-review='.length);
    const match=/^(\d{10})\.([a-f0-9]{64})$/.exec(value??'');
    const now=Math.floor(Date.now()/1000);
    if(!match || Number(match[1])<now || Number(match[1])>now+1800 || !env.REVIEW_SECRET || env.REVIEW_SECRET.length<32) return missing();
    const enc=new TextEncoder(),key=await crypto.subtle.importKey('raw',enc.encode(env.REVIEW_SECRET),{name:'HMAC',hash:'SHA-256'},false,['verify']);
    const sig=Uint8Array.from(match[2].match(/../g),p=>parseInt(p,16));
    if(!await crypto.subtle.verify('HMAC',key,sig,enc.encode([url.origin,env.SOURCE_PROJECT_ID,match[1]].join('|')))) return missing();
    const root='/api/projects/'+encodeURIComponent(env.SOURCE_PROJECT_ID);
    let response;
    if(url.pathname.startsWith(root+'/')) {
      const headers=new Headers({'Authorization':'Bearer '+env.MIGRATION_MEMBERSHIP,'X-Turnkey-Staging-Mode':'read'});
      const stub=env.PROJECTS.get(env.PROJECTS.idFromName(env.SOURCE_PROJECT_ID));
      response=await stub.fetch(new Request(request.url,{method:request.method,headers,redirect:'manual'}));
      if(url.pathname===root+'/session' && response.ok && request.method==='GET')
        response=Response.json({...await response.json(),canEdit:false});
    } else if(url.pathname==='/design.html'||/^\/bundle\/[\w.-]+$/.test(url.pathname)){
      response=await env.ASSETS.fetch(new Request(request.url,{method:request.method,redirect:'manual'}));
    } else return missing();
    const headers=new Headers(response.headers);
    headers.set('Cache-Control','private, no-store');
    headers.set('Referrer-Policy','no-referrer');
    headers.set('X-Content-Type-Options','nosniff');
    return new Response(response.body,{status:response.status,headers});
  }
};

// Account and project OAuth authorization servers. The host supplies its
// canonical origin, allowed local callback port and existing membership system.
import {readOAuthBody} from './oauth-body.mjs';
import {rejectHostedRequest} from './hosted-request.mjs';
import {browserBrand} from '../shared/browser-brand.mjs';
import {isReviewerCopyId,isReviewerSubject} from '../shared/reviewer.mjs';
import {createBearerProjectAuthorizer, createProjectResourceMetadata} from './project-api.mjs';

const hostedClients = new Map([
  ['chatgpt',{name:'ChatGPT',redirect:'https://chatgpt.com/connector_platform_oauth_redirect'}],
  ['claude',{name:'Claude',redirect:'https://claude.ai/api/mcp/auth_callback'}],
]);
const methods = ['none','client_secret_post','client_secret_basic'];
const scopes = ['turnkey:read','turnkey:write'];
// Grant IDs persist across refreshes. The separator cannot occur in an old
// base64url ID, so existing grants keep their original design-only writes.
const homeConsentVersion = 'homes-v1';
const homeGrantPrefix = homeConsentVersion+'.';
const membersConsentVersion = 'homes-v2';
const membersGrantPrefix = membersConsentVersion+'.';
const sharingConsentVersion = 'homes-v3';
const sharingGrantPrefix = sharingConsentVersion+'.';
const managesSharing = id => id.startsWith(sharingGrantPrefix);
const managesMembers = id => id.startsWith(membersGrantPrefix) || managesSharing(id);
const managesHomes = id => id.startsWith(homeGrantPrefix) || managesMembers(id);
const reviewerCopyPrefix = 'reviewer-copy-v1.';
const properties = { 'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff' };
const rand = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const encoder = new TextEncoder();
const base64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const sha = async text => base64url(await crypto.subtle.digest('SHA-256',encoder.encode(text)));
const json = (data,status=200) => Response.json(data,{status,headers:properties});
const redirect = url => new Response(null,{status:303,headers:{...properties,Location:url}});
const escape = value => value.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;');
class OAuthError extends Error {
  constructor(code,description,status=400) { super(description);this.code=code;this.status=status; }
}
function invalid(code,message,status) {throw new OAuthError(code,message,status);}
function single(fields,key) {
  if(fields.getAll(key).length>1) invalid('invalid_request','Duplicate '+key+' parameter.');
  return fields.get(key);
}
async function body(request) {
  const data=await readOAuthBody(request);
  if(!data) invalid('invalid_request','Request body too large.',413);
  return data.text();
}
function requestedScopes(value) {
  const requested = value===null ? ['turnkey:read'] : [...new Set(value.split(' '))].sort();
  if(!requested.includes('turnkey:read') || requested.some(s=>!scopes.includes(s)&&s!=='offline_access')) {
    invalid('invalid_scope','Request Turnkey read access and optionally write access or offline access.');
  }
  return requested.join(' ');
}
function assertType(request,type) {
  if(request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!==type) invalid('invalid_request','Unexpected request media type.',415);
}

// Called in the directory's final deletion transaction. Account grants and
// all other projects have separate realms and remain usable.
export function forgetProjectOAuth(sql, projectId, resource) {
  const realm = JSON.stringify([projectId,resource]);
  for (const table of ['turnkey_oauth_tokens','turnkey_oauth_grants','turnkey_oauth_keys'])
    sql.exec('DELETE FROM '+table+' WHERE realm=?',realm);
}

// Account and project issuers in the directory share storage. Remove every
// credential for this subject, including pending codes and spent tokens.
export function forgetAccountOAuth(sql, subject) {
  sql.exec(`DELETE FROM turnkey_oauth_tokens WHERE (realm,grant_id) IN
    (SELECT realm,id FROM turnkey_oauth_grants WHERE subject=?)`,subject);
  sql.exec('DELETE FROM turnkey_oauth_grants WHERE subject=?',subject);
}

export function createProjectOAuth(config) {
  return createOAuth(config);
}

// An account grant authenticates a subject, even when they have no homes.
// It never grants project membership. Resolve homes from the trusted directory
// on every use so invitations and revocations take effect without a new login.
export function createAccountOAuth({origin,sql,transaction,getEditor,homes,signInUrl,now,localCallbackPort,chatgptCallback,reviewerActive,projectMembers=false}) {
  if (typeof homes !== 'function') throw TypeError('Supply the account home lookup.');
  const issuerPath='/oauth/account';
  const server=createOAuth({origin,sql,transaction,getEditor,signInUrl,now,localCallbackPort,chatgptCallback,
    projectMembers,resourcePath:'/mcp',resourceName:'Turnkey',issuerPath,projectId:issuerPath,
    consentName:'all homes you can access now or in the future',
    isMember:async subject=>!isReviewerSubject(subject) || await reviewerActive?.(subject)===true},true);
  return {...server,async authorize(request,action='read') {
    if (action!=='read' && action!=='write') throw TypeError('Expected a read or write operation.');
    const grant=await server.authorize(request,{projectId:issuerPath,action});
    return {...grant,homes:isReviewerSubject(grant.actor.id) ? [] : await homes(grant.actor.id)};
  }};
}

function createOAuth({origin,projectId,resourcePath,issuerPath='',resourceName='Turnkey project',consentName=resourceName,sql,transaction,getEditor,isMember,canWriteProject,signInUrl,now=Date.now,localCallbackPort,chatgptCallback,projectMembers}, account=false) {
  const clients=new Map(hostedClients);
  if (account && chatgptCallback!==undefined) {
    // Bind the exact callback ID into the signed client ID. A new directory
    // callback must never receive codes issued to a previous registration.
    const match=typeof chatgptCallback==='string' &&
      /^https:\/\/chatgpt\.com\/connector\/oauth\/([A-Za-z0-9_-]{1,128})$/.exec(chatgptCallback);
    if (!match) throw TypeError('Supply the exact ChatGPT callback URL for this connection.');
    clients.set('chatgpt-'+match[1],{name:'ChatGPT',redirect:chatgptCallback});
  }
  // Bind the port into the signed registration, so changing it cannot move
  // existing authorization codes to a different local listener.
  if (localCallbackPort!==undefined) {
    const port=Number(localCallbackPort);
    if (!['number','string'].includes(typeof localCallbackPort) || !Number.isInteger(port) ||
        port<1024 || port>65535 || String(port)!==String(localCallbackPort))
      throw TypeError('Supply a fixed local OAuth callback port from 1024 to 65535.');
    clients.set('local-'+port,{name:'Local MCP client (localhost:'+port+')',redirect:'http://localhost:'+port+'/callback'});
  }
  if(new URL(origin).origin!==origin || !origin.startsWith('https://') || !projectId || ![transaction,getEditor,isMember,signInUrl].every(v=>typeof v==='function')) throw TypeError('Supply the canonical HTTPS origin, project, membership and sign-in callbacks.');
  const standalone=resourcePath===undefined && !issuerPath;
  const resource=new URL(standalone ? '/mcp' : resourcePath ?? '/api/mcp',origin);
  if(resource.origin!==origin || resource.search || resource.hash) throw TypeError('The resource must use a path on the configured origin.');
  if (!account && issuerPath && !/^\/oauth\/projects\/[a-zA-Z0-9_-]{1,128}$/.test(issuerPath)) throw TypeError('Invalid project issuer path.');
  const endpoints = issuerPath || '/oauth';
  // The standalone routes identify one resource. Retain the original realm
  // so existing registrations, pending codes and refresh grants keep working.
  const issuer=origin+issuerPath;
  // Keep account grants and signing keys distinct even if an older project
  // used the same /mcp URL in this database.
  const realm=JSON.stringify(account ? ['account',issuer,resource.href] : [projectId,standalone ? origin+'/api/mcp' : resource.href]);
  const metadataPath='/.well-known/oauth-protected-resource';
  const metadata=new Map(),targets=new Map();
  function addTarget(url) {
    const path=metadataPath+url.pathname,resourceMetadataUrl=origin+path;
    metadata.set(path,url.href);
    const verify=createBearerProjectAuthorizer({projectId,resource:url.href,resourceMetadataUrl,verifyToken,includeWriteAccess:account});
    targets.set(url.href,{resourceMetadataUrl,verify});
  }
  addTarget(resource);
  if (standalone) addTarget(new URL('/api/mcp',origin));
  // RFC 8707 §2 permits a predefined resource when the client omits it.
  // Use the verified registration, never a callback supplied by the caller.
  function directoryDefault(c) {
    return account && targets.size===1 && c.redirect===chatgptCallback ? resource.href : null;
  }
  if (!issuerPath) metadata.set(metadataPath,resource.href);
  const asMetadata='/.well-known/oauth-authorization-server'+issuerPath;
  const allowed=new Set([...metadata.keys(),asMetadata,...['register','authorize','token','revoke'].map(action=>endpoints+'/'+action)]);
  const run=(q,...args)=>sql.exec(q,...args);
  const first=(q,...args)=>[...run(q,...args)][0];
  transaction(()=>{
    run('CREATE TABLE IF NOT EXISTS turnkey_oauth_keys(realm TEXT PRIMARY KEY, secret TEXT NOT NULL)');
    run('CREATE TABLE IF NOT EXISTS turnkey_oauth_grants(realm TEXT, id TEXT, client TEXT, subject TEXT, scope TEXT, expires INTEGER, PRIMARY KEY(realm,id))');
    run('CREATE TABLE IF NOT EXISTS turnkey_oauth_tokens(realm TEXT, digest TEXT, grant_id TEXT, kind TEXT, data TEXT, expires INTEGER, spent INTEGER DEFAULT 0, PRIMARY KEY(realm,digest))');
    if (account && chatgptCallback)
      run('CREATE TABLE IF NOT EXISTS turnkey_reviewer_consents(digest TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
    run('CREATE INDEX IF NOT EXISTS turnkey_oauth_grant_tokens ON turnkey_oauth_tokens(realm,grant_id)');
    if(!first('SELECT 1 FROM turnkey_oauth_keys WHERE realm=?',realm)) run('INSERT INTO turnkey_oauth_keys VALUES(?,?)',realm,rand());
  });
  const key=crypto.subtle.importKey('raw',encoder.encode(first('SELECT secret FROM turnkey_oauth_keys WHERE realm=?',realm).secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
  async function sign(value) {return base64url(await crypto.subtle.sign('HMAC',await key,encoder.encode(value)));}
  async function verifySignature(value,signature) {
    if(!/^[\w-]{43}$/.test(signature)) return false;
    const bytes=Uint8Array.from(atob(signature.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
    return crypto.subtle.verify('HMAC',await key,bytes,encoder.encode(value));
  }
  async function registration(request) {
    assertType(request,'application/json');
    let input;try{input=JSON.parse(await body(request));}catch(error){if(error instanceof OAuthError)throw error;invalid('invalid_client_metadata','Expected client metadata.');}
    const redirects=input?.redirect_uris;
    const entry=Array.isArray(redirects) && redirects.length===1 && [...clients].find(([,c])=>c.redirect===redirects[0]);
    if(!entry) invalid('invalid_redirect_uri','Register an exact connector callback enabled by the host.');
    const method=input.token_endpoint_auth_method ?? 'client_secret_basic';
    if(!methods.includes(method)) invalid('invalid_client_metadata','Unsupported token endpoint authentication method.');
    const prefix=[entry[0],method,rand()].join('.');
    const id=prefix+'.'+await sign('registration:'+prefix);
    return json({client_id:id,client_name:entry[1].name,redirect_uris:[entry[1].redirect],token_endpoint_auth_method:method,
      grant_types:['authorization_code','refresh_token'],response_types:['code'],
      ...(method!=='none'?{client_secret:await sign('secret:'+id),client_secret_expires_at:0}:{})},201);
  }
  async function client(id) {
    if(typeof id!=='string'||id.length>256) invalid('invalid_client','Unknown connector client.',401);
    const parts=id.split('.');
    if(parts.length!==4 || !clients.has(parts[0]) || !methods.includes(parts[1]) || !/^[\w-]{43}$/.test(parts[2]) || !await verifySignature('registration:'+parts.slice(0,3).join('.'),parts[3])) invalid('invalid_client','Unknown connector client.',401);
    return {...clients.get(parts[0]),id,method:parts[1]};
  }
  function clean() {
    run('DELETE FROM turnkey_oauth_tokens WHERE realm=? AND expires<=?',realm,now());
    run('DELETE FROM turnkey_oauth_grants WHERE realm=? AND expires<=?',realm,now());
  }
  function revoke(id) {
    run('DELETE FROM turnkey_oauth_tokens WHERE realm=? AND grant_id=?',realm,id);
    run('DELETE FROM turnkey_oauth_grants WHERE realm=? AND id=?',realm,id);
  }
  const tokenRow = digest=>first('SELECT t.*,g.client,g.subject,g.scope FROM turnkey_oauth_tokens t JOIN turnkey_oauth_grants g ON t.realm=g.realm AND t.grant_id=g.id WHERE t.realm=? AND t.digest=? AND t.expires>? AND g.expires>?',realm,digest,now(),now());
  function token(digest,grant,kind,data,lifetime) {
    run('INSERT INTO turnkey_oauth_tokens(realm,digest,grant_id,kind,data,expires) VALUES(?,?,?,?,?,?)',realm,digest,grant,kind,data,now()+lifetime);
  }
  async function consent(request,url) {
    const post=request.method==='POST';
    if(post) {
      if(request.headers.get('Origin')!==origin) invalid('access_denied','Open the consent page on Turnkey.',403);
      assertType(request,'application/x-www-form-urlencoded');
    }
    const fields=post?new URLSearchParams(await body(request)):url.searchParams;
    const c=await client(single(fields,'client_id'));
    if(single(fields,'redirect_uri')!==c.redirect) invalid('invalid_request','The callback does not match this connector.');
    const state=single(fields,'state');
    const callback = params=>{
      const target=new URL(c.redirect);
      for(const [k,v] of Object.entries({...params,iss:issuer,...(state?{state}:{})})) target.searchParams.set(k,v);
      return redirect(target.href);
    };
    try {
      if(state!==null && state.length>1024) invalid('invalid_request','State is too long.');
      if(single(fields,'response_type')!=='code') invalid('unsupported_response_type','Use the authorization code flow.');
      // The consent form always includes the resolved target, even if the
      // initial directory request omitted it. Require it on the form POST.
      const target=single(fields,'resource') ?? (post ? null : directoryDefault(c));
      if(!targets.has(target)) invalid('invalid_target','Request this project MCP resource.');
      const scope=requestedScopes(single(fields,'scope'));
      const challenge=single(fields,'code_challenge');
      if(single(fields,'code_challenge_method')!=='S256' || !/^[\w-]{43}$/.test(challenge??'')) invalid('invalid_request','Supply an S256 PKCE challenge.');
      const editor=await getEditor(request);
      const reviewer=account && editor?.reviewer===true && isReviewerSubject(editor.subject);
      if (!reviewer && (editor?.reviewer || isReviewerSubject(editor?.subject)))
        invalid('access_denied','This connection cannot use a sample identity.',403);
      if(typeof editor?.subject!=='string' || !editor.subject || !await isMember(editor.subject)) {
        if(post || (issuerPath && editor)) invalid('access_denied',account?'Sign in to your Turnkey account.':'Sign in as an invited project member.',403);
        return redirect(signInUrl(url.pathname+url.search));
      }
      const wantsWrite=scope.split(' ').includes('turnkey:write');
      const projectReadOnly=!account && canWriteProject && !canWriteProject(editor.subject);
      const write=!reviewer && !projectReadOnly && wantsWrite;
      const copy=reviewer && wantsWrite && directoryDefault(c)===target;
      let reviewerConsent=null, copyDigest;
      if (copy) {
        // A previously displayed read-only consent cannot authorize a copy.
        // Keep only a digest of this approval, never the client's state or nonce.
        reviewerConsent=post ? single(fields,'reviewer_consent') : rand();
        if (!reviewerConsent) invalid('access_denied','Open the copy consent page again.',403);
        copyDigest=await sign(JSON.stringify([reviewerCopyPrefix,reviewerConsent,editor.subject,c.id,target,scope,challenge,state||'']));
        if (!post) {
          run('DELETE FROM turnkey_reviewer_consents WHERE expires<=?',now());
          run('INSERT INTO turnkey_reviewer_consents VALUES(?,?)',copyDigest,now()+600000);
        }
      } else if (reviewer) reviewerConsent=await sign('reviewer-consent:'+editor.subject+':'+challenge);
      if(!post) {
        // Render only recognized fields. Neither the client name nor the
        // requested permissions are accepted as human-readable caller input.
        const data={client_id:c.id,redirect_uri:c.redirect,response_type:'code',resource:target,scope,code_challenge:challenge,code_challenge_method:'S256',...(state?{state}:{})};
        if(account && write) data.consent_version=projectMembers ? sharingConsentVersion : homeConsentVersion;
        if(reviewer) data.reviewer_consent=reviewerConsent;
        const hidden=Object.entries(data).map(([k,v])=>'<input type="hidden" name="'+k+'" value="'+escape(v)+'">').join('');
        const rights=write?'view designs, edit working copies and save revisions':'view designs and their history';
        const permission=copy ? 'to edit new branches on a separate disposable copy of the synthetic Maple House sample'
          : reviewer ? 'read-only access to the synthetic Maple House sample'
          : 'to '+(account?'list your homes and ':'')+rights+' in '+escape(consentName);
        const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect ${c.name} · turnkey.place</title>
${issuerPath ? browserBrand : ''}
<link rel="stylesheet" href="${issuerPath ? '/app/house.css' : '/google-login.css'}">
${issuerPath ? '<body data-onboarding="consent"><main class="home-content">' : '<main>'}
<h1>Connect ${c.name}</h1>
<p>Allow ${c.name} ${permission}?</p>
${copy ? '<p>Each connection gets its own copy. Only new branches can be edited. The main branch is read-only. The copy resets after 24 hours.</p>' : ''}
${reviewer ? '<p>This connection cannot access personal homes or manage homes. Access ends when the reviewer credential is disabled or replaced.</p>' : ''}
${account && write ? '<p>This also lets the assistant create new homes where enabled and rename, archive or restore homes you own. Permanent deletion of a managed home requires your explicit confirmation.</p>' : ''}
${account && write && projectMembers ? '<p>It can also save private view links, invite people by email, manage members, review and decide access requests, and revoke public view links wherever your project role allows it.</p>' : ''}
<p>This connection can stay active for up to 90 days.</p>
<form method="post" action="${endpoints}/authorize">${hidden}
<button class="home-primary" name="decision" value="allow">Allow access</button>
<button class="home-secondary" name="decision" value="deny">Cancel</button></form></main></html>`;
        // no-referrer makes browsers send Origin: null on a form POST.
        // Keep the origin for the CSRF check without disclosing the OAuth query.
        return new Response(page,{headers:{...properties,'Referrer-Policy':'strict-origin','Content-Type':'text/html; charset=utf-8',
          'Content-Security-Policy':"default-src 'none'; style-src 'self'; " + (issuerPath ? "font-src 'self'; img-src 'self'; " : "") + "frame-ancestors 'none'; base-uri 'none'"}});
      }
      if(single(fields,'decision')!=='allow') {
        if (copy) run('DELETE FROM turnkey_reviewer_consents WHERE digest=?',copyDigest);
        return callback({error:'access_denied'});
      }
      if(account && !copy && single(fields,'reviewer_consent')!==reviewerConsent)
        invalid('access_denied','Open the consent page again after switching accounts.',403);
      // A form opened before the expanded consent was shown can still post.
      const consent=account && write && single(fields,'consent_version');
      const prefix=projectMembers && consent===sharingConsentVersion ? sharingGrantPrefix :
        projectMembers && consent===membersConsentVersion ? membersGrantPrefix :
        consent===homeConsentVersion ? homeGrantPrefix : '';
      const grant=copy ? reviewerCopyPrefix+crypto.randomUUID() : prefix+rand();
      const code=rand(),digest=await sha(code);
      transaction(()=>{
        // Consent can race account deletion while computing the code digest.
        if(editor.isCurrent && !editor.isCurrent()) invalid('access_denied','Sign in again.',403);
        if (copy && !first('DELETE FROM turnkey_reviewer_consents WHERE digest=? AND expires>? RETURNING 1',copyDigest,now()))
          invalid('access_denied','Open the copy consent page again.',403);
        clean();
        run('INSERT INTO turnkey_oauth_grants VALUES(?,?,?,?,?,?)',realm,grant,c.id,editor.subject,
          (reviewer && !copy) || projectReadOnly ? 'turnkey:read' : scope,now()+90*86400000);
        token(digest,grant,'code',challenge,300000);
      });
      return callback({code});
    } catch(error) {
      if(error instanceof OAuthError) return callback({error:error.code,error_description:error.message});
      throw error;
    }
  }
  async function authenticateClient(request,form) {
    const header=request.headers.get('Authorization');
    let id=single(form,'client_id'),secret=single(form,'client_secret');
    if(header) {
      if(secret!==null||!header.startsWith('Basic ')) invalid('invalid_client','Invalid client authentication.',401);
      try {
        const basic=atob(header.slice(6));
        const split=basic.indexOf(':');
        if(split<1)throw Error();
        const headerId=decodeURIComponent(basic.slice(0,split));
        if(id!==null && id!==headerId) throw Error();
        id=headerId;secret=decodeURIComponent(basic.slice(split+1));
      }catch{invalid('invalid_client','Invalid client authentication.',401);}
    }
    const c=await client(id);
    if(c.method==='none' ? header || secret!==null :
       (Boolean(header)!==(c.method==='client_secret_basic') || !await verifySignature('secret:'+id,secret??''))) {
      invalid('invalid_client','Invalid client authentication.',401);
    }
    return c;
  }
  async function exchange(request,revokeOnly) {
    assertType(request,'application/x-www-form-urlencoded');
    const form=new URLSearchParams(await body(request)),c=await authenticateClient(request,form);
    const type=single(form,'grant_type'),refresh=type==='refresh_token';
    if(!revokeOnly && !refresh && type!=='authorization_code') invalid('unsupported_grant_type','Unsupported grant.');
    const raw=single(form,revokeOnly?'token':refresh?'refresh_token':'code');
    const digest=await sha(raw??'');
    const row=tokenRow(digest);
    if(revokeOnly) {
      if(row?.client===c.id)transaction(()=>revoke(row.grant_id));
      return new Response(null,{status:200,headers:properties});
    }
    if(!row || row.client!==c.id || row.kind!==(refresh?'refresh':'code')) invalid('invalid_grant','Invalid or expired authorization.');
    const target=single(form,'resource') ?? (refresh ? null : directoryDefault(c));
    if((!refresh || target!==null) && !targets.has(target)) invalid('invalid_target','Incorrect project resource.');
    if(!refresh) {
      const verifier=single(form,'code_verifier')??'';
      if(!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || await sha(verifier)!==row.data || single(form,'redirect_uri')!==c.redirect) invalid('invalid_grant','Code verification failed.');
    }
    const wanted=single(form,'scope');
    // Read-only sample clients can repeat the original broader scopes.
    // A refresh or exchange can never upgrade such a grant to a writable copy.
    const sample=isReviewerSubject(row.subject) && row.scope==='turnkey:read';
    const projectReadOnly=!account && canWriteProject && !canWriteProject(row.subject);
    if(wanted!==null && requestedScopes(wanted)!==row.scope && !sample && !projectReadOnly)
      invalid('invalid_scope','Reconnect to change the granted permissions.');
    if(!account && isReviewerSubject(row.subject)) invalid('invalid_grant','Invalid authorization.');
    if(!await isMember(row.subject)) {transaction(()=>revoke(row.grant_id));invalid('invalid_grant','Project membership has ended.');}
    const access=rand(),next=rand(),[accessHash,nextHash]=await Promise.all([sha(access),sha(next)]);
    const success=transaction(()=>{
      const live=tokenRow(digest);
      if(!live)return false;
      if(live.spent) {revoke(live.grant_id);return false;}
      run('UPDATE turnkey_oauth_tokens SET spent=1 WHERE realm=? AND digest=?',realm,digest);
      clean();
      token(accessHash,live.grant_id,'access','',3600000);
      token(nextHash,live.grant_id,'refresh','',30*86400000);
      return true;
    });
    if(!success) invalid('invalid_grant','Reconnect the account to obtain a new grant.');
    return json({access_token:access,token_type:'Bearer',expires_in:3600,refresh_token:next,scope:projectReadOnly?'turnkey:read':row.scope});
  }
  async function verifyToken(raw) {
    if(!/^[\w-]{43}$/.test(raw))return null;
    const row=tokenRow(await sha(raw));
    if(row?.kind!=='access' || row.spent || (!account && isReviewerSubject(row.subject))) return null;
    if(!await isMember(row.subject)) {transaction(()=>revoke(row.grant_id));return null;}
    // The trusted Google subject is also the browser editor's durable identity.
    const reviewer=isReviewerSubject(row.subject);
    let reviewerCopyId;
    if (reviewer && row.grant_id.startsWith(reviewerCopyPrefix)) {
      reviewerCopyId='turnkey-reviewer-copy-'+row.grant_id.slice(reviewerCopyPrefix.length);
      if (!isReviewerCopyId(reviewerCopyId) || !directoryDefault(await client(row.client))) return null;
    }
    const projectReadOnly=!account && canWriteProject && !canWriteProject(row.subject);
    return {sub:row.subject,aud:[...targets.keys()],projects:[projectId],scope:(reviewer && !reviewerCopyId) || projectReadOnly?'turnkey:read':row.scope,
      ...(reviewerCopyId && {reviewerCopyId}),
      canManageHomes:account && !reviewer && managesHomes(row.grant_id),
      canManageProjectMembers:account && !reviewer && managesMembers(row.grant_id),
      canManageSharing:account && !reviewer && managesSharing(row.grant_id)};
  }
  // The app first authorizes the MCP request, then calls the directory again
  // to create the home. Recheck at the actual write, after both async digests.
  async function creationCheck(authorization, subject, consent = false) {
    const raw = /^Bearer ([\w-]{43})$/i.exec(authorization ?? '')?.[1];
    const digest = raw && await sha(raw);
    const permitted = consent === 'sharing' ? managesSharing : consent ? managesMembers : managesHomes;
    return () => {
      const row = digest && tokenRow(digest);
      return account && !isReviewerSubject(subject) && row?.kind === 'access' && !row.spent && row.subject === subject &&
        permitted(row.grant_id) &&
        row.scope.split(' ').includes('turnkey:write');
    };
  }
  // Older trusted workers checked canWrite and canManageHomes on the exact
  // grant but forwarded only the resulting subject to the private create RPC.
  function hasCreationGrant(subject) {
    return account && !isReviewerSubject(subject) && Boolean(first(`SELECT 1 FROM turnkey_oauth_grants g JOIN turnkey_oauth_tokens t
      ON g.realm=t.realm AND g.id=t.grant_id WHERE g.realm=? AND g.subject=? AND (g.id GLOB ? OR g.id GLOB ? OR g.id GLOB ?)
      AND instr(' '||g.scope||' ',' turnkey:write ')>0 AND g.expires>? AND t.expires>?
      AND t.spent=0 AND t.kind='access' LIMIT 1`,realm,subject,homeGrantPrefix+'*',membersGrantPrefix+'*',sharingGrantPrefix+'*',now(),now()));
  }
  const authorize=async(request,context)=>{
    const {origin:host,pathname}=new URL(request.url);
    const verifier=targets.get(host+pathname);
    if(!verifier) invalid('invalid_target','Incorrect project resource.',403);
    try {return await verifier.verify(request,context);}
    catch(error) {
      if(error.code==='insufficient_scope') error.headers={'WWW-Authenticate':'Bearer resource_metadata="'+verifier.resourceMetadataUrl+'", error="insufficient_scope", scope="turnkey:read turnkey:write"'};
      throw error;
    }
  };
  // Bind a watch to the same revocable grant across access-token rotations.
  // The opaque grant ID cannot be exchanged for credentials.
  async function eventGrant(authorization) {
    const token = /^Bearer ([\w-]{43})$/i.exec(authorization ?? '')?.[1];
    const row = token && tokenRow(await sha(token));
    if (row?.kind !== 'access' || row.spent || isReviewerSubject(row.subject) || !row.scope.split(' ').includes('turnkey:read')) return null;
    return {subject:row.subject, grantId:row.grant_id, account, chatgpt:/^chatgpt(?:-[\w-]+)?\./.test(row.client)};
  }
  function eventGrantActive({subject, grantId}) {
    if (isReviewerSubject(subject)) return false;
    return Boolean(first(`SELECT 1 FROM turnkey_oauth_grants g JOIN turnkey_oauth_tokens t
      ON g.realm=t.realm AND g.id=t.grant_id WHERE g.realm=? AND g.id=? AND g.subject=?
      AND g.expires>? AND t.expires>? AND t.spent=0 AND t.kind IN ('access','refresh') LIMIT 1`,
      realm,grantId,subject,now(),now()));
  }
  return {authorize,creationCheck,hasCreationGrant,eventGrant,eventGrantActive,matches:path=>allowed.has(path),async handle(request) {
    const url=new URL(request.url);
    if(url.origin!==origin || !allowed.has(url.pathname))return new Response(null,{status:404});
    const blocked=rejectHostedRequest(request,{application:true});
    if (blocked) return blocked;
    try {
      const path=url.pathname;
      if(path.startsWith('/.well-known/')) {
        if(!['GET','HEAD'].includes(request.method)) return new Response(null,{status:405,headers:{Allow:'GET, HEAD'}});
        const doc=path===asMetadata?{issuer,authorization_endpoint:origin+endpoints+'/authorize',token_endpoint:origin+endpoints+'/token',registration_endpoint:origin+endpoints+'/register',revocation_endpoint:origin+endpoints+'/revoke',
          token_endpoint_auth_methods_supported:methods,response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],scopes_supported:[...scopes,'offline_access'],code_challenge_methods_supported:['S256'],authorization_response_iss_parameter_supported:true}:createProjectResourceMetadata({resource:metadata.get(path),authorizationServers:[issuer],resourceName});
        return new Response(request.method==='HEAD'?null:JSON.stringify(doc),{headers:{...properties,'Content-Type':'application/json'}});
      }
      if(path===endpoints+'/authorize' && ['GET','POST'].includes(request.method))return await consent(request,url);
      if(request.method!=='POST')return new Response(null,{status:405,headers:{Allow:path===endpoints+'/authorize'?'GET, POST':'POST'}});
      if(path===endpoints+'/register')return await registration(request);
      return await exchange(request,path===endpoints+'/revoke');
    }catch(error){
      if(error instanceof OAuthError)return json({error:error.code,error_description:error.message},error.status);
      throw error;
    }
  }};
}


// Scope hints let chat clients request write consent when a person first
// chooses a mutating tool. The project service enforces scopes independently.
export function withProjectOAuthTools(service) {
  return {...service,listTools:()=>service.listTools().map(({requiresWriteScope,...tool})=>{
    const securitySchemes=[{type:'oauth2',scopes:tool.annotations?.readOnlyHint && !requiresWriteScope
      ? ['turnkey:read'] : ['turnkey:read','turnkey:write']}];
    return {...tool,securitySchemes,_meta:{...tool._meta,securitySchemes}};
  })};
}

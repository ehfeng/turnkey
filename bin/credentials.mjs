import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,lstat,readFile,rename,rmdir,unlink,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const secret = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('base64url');
const issuer = origin => origin+'/oauth/account';
const validToken = value => typeof value==='string' && /^[A-Za-z0-9_-]+$/.test(value);

export function accountOrigin(value=process.env.TURNKEY_ORIGIN) {
  const url=URL.parse(value);
  if(url?.protocol!=='https:' || url.username || url.password || url.href!==url.origin+'/')
    throw Error('Set TURNKEY_ORIGIN or pass --origin with the HTTPS origin of your Turnkey host.');
  return url.origin;
}

// An explicit account selection may choose another saved login. An injected
// token must stay bound to the host configured by the calling script.
export function scriptToken(url,{explicitWorktreeEndpoint=false}={}) {
  const token=process.env.TURNKEY_MCP_TOKEN;
  if(!token) return;
  if(!process.env.TURNKEY_ORIGIN && !process.env.TURNKEY_MCP_URL && !explicitWorktreeEndpoint)
    throw Error('Set TURNKEY_ORIGIN or TURNKEY_MCP_URL alongside TURNKEY_MCP_TOKEN. --origin alone cannot bind a token.');
  if(process.env.TURNKEY_ORIGIN && accountOrigin()!==url.origin)
    throw Error('Cannot send TURNKEY_MCP_TOKEN to an origin other than TURNKEY_ORIGIN.');
  if(process.env.TURNKEY_MCP_URL && URL.parse(process.env.TURNKEY_MCP_URL)?.origin!==url.origin)
    throw Error('Cannot send TURNKEY_MCP_TOKEN to an origin other than the host in TURNKEY_MCP_URL.');
  if(!/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw Error('Invalid TURNKEY_MCP_TOKEN.');
  return token;
}

function credentialsFile(origin) {
  return join(homedir(),'.turnkey','account-'+hash(origin)+'.json');
}
async function checkPrivate(path,isDirectory) {
  const info=await lstat(path);
  if(!(isDirectory ? info.isDirectory() : info.isFile()) ||
      (process.getuid && (info.uid!==process.getuid() || (info.mode & 0o077))))
    throw Error('Expected a private '+(isDirectory?'directory':'file')+' owned by you at '+path);
}
async function load(origin) {
  const file=credentialsFile(origin);
  try {
    await checkPrivate(join(homedir(),'.turnkey'),true);
    await checkPrivate(file,false);
  } catch(error) {
    if(error.code==='ENOENT') return null;
    throw error;
  }
  let grant;
  try { grant=JSON.parse(await readFile(file,'utf8')); } catch {}
  if(grant?.origin!==origin || !grant.clientId || !Number.isFinite(grant.expiresAt) ||
      !validToken(grant.accessToken) || !validToken(grant.refreshToken))
    throw Error('Invalid Turnkey credentials at '+file);
  return grant;
}

// A spent refresh token revokes the entire grant. Serialize rotation, logout
// and replacement across CLI processes, and reread the file inside the lock.
async function locked(origin,action) {
  const directory=join(homedir(),'.turnkey');
  await mkdir(directory,{recursive:true,mode:0o700});
  await checkPrivate(directory,true);
  const file=credentialsFile(origin);
  const lock=file+'.lock';
  for(let attempt=0;;attempt++) {
    try {await mkdir(lock,{mode:0o700});break;}
    catch(error) {
      if(error.code!=='EEXIST') throw error;
      if(attempt>=300) throw Error('Turnkey credentials are busy. Check for an interrupted command at '+lock);
      await delay(50);
    }
  }
  try {
    const save=async grant=>{
      const temp=file+'.'+secret();
      await writeFile(temp,JSON.stringify(grant),{mode:0o600,flag:'wx'});
      try {await rename(temp,file);}
      catch(error) {await unlink(temp);throw error;}
    };
    return await action(await load(origin),save);
  } finally {await rmdir(lock);}
}

// These are the fixed paths for Turnkey's account issuer (server/project-oauth.mjs).
// Never take a token destination from a checkout, callback, or credentials file.
async function post(origin,endpoint,body) {
  const form=body instanceof URLSearchParams;
  const response=await fetch(issuer(origin)+'/'+endpoint,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(10_000),
    headers:form?{}:{'Content-Type':'application/json'},body:form?body:JSON.stringify(body)
  });
  if(!response.ok) {
    if(endpoint==='register' && response.status===400)
      throw Error('Registration failed. Match --callback-port to MCP_LOCAL_CALLBACK_PORT on the account server.');
    if(endpoint==='token' && [400,401].includes(response.status))
      throw Error('This authorization is no longer valid. Run turnkey login again.');
    throw Error('Turnkey OAuth '+endpoint+' failed (HTTP '+response.status+').');
  }
  if(endpoint!=='revoke') {
    try {return await response.json();} catch {throw Error('Invalid Turnkey OAuth response.');}
  }
}

async function exchange(origin,clientId,fields) {
  const now=Date.now();
  const token=await post(origin,'token',new URLSearchParams({client_id:clientId,resource:origin+'/mcp',...fields}));
  if(token?.token_type!=='Bearer' || !validToken(token.access_token) || !validToken(token.refresh_token) ||
      !Number.isSafeInteger(token.expires_in) || token.expires_in<=0 || typeof token.scope!=='string')
    throw Error('Invalid token response. Run turnkey login again.');
  return {origin,clientId,scope:token.scope,accessToken:token.access_token,
    refreshToken:token.refresh_token,expiresAt:now+token.expires_in*1000};
}

export async function savedToken(origin) {
  const current=await load(origin);
  if(!current) throw Error('Run turnkey login for '+origin+' or set TURNKEY_MCP_TOKEN.');
  const fresh=grant=>grant.expiresAt>Date.now()+60_000;
  if(fresh(current)) return current.accessToken;
  return locked(origin,async (grant,save)=>{
    if(!grant) throw Error('Run turnkey login again.');
    if(fresh(grant)) return grant.accessToken;
    const next=await exchange(origin,grant.clientId,{grant_type:'refresh_token',refresh_token:grant.refreshToken});
    await save(next);
    return next.accessToken;
  });
}

async function receiveCode(port,url) {
  const {searchParams:params,origin}=url;
  const servers=[];
  const {promise,resolve,reject}=Promise.withResolvers();
  function callbackHandler(req,res) {
    const callback=URL.parse(req.url,params.get('redirect_uri'));
    const query=callback?.searchParams;
    const matches=(name,value)=>query.getAll(name).length===1 && query.get(name)===value;
    res.setHeader('Connection','close');
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Type','text/plain; charset=utf-8');
    if(req.method!=='GET' || !req.url.startsWith('/callback?') || req.headers.host!=='localhost:'+port ||
        !callback || callback.origin+callback.pathname!==params.get('redirect_uri') ||
        !matches('state',params.get('state')) || !matches('iss',issuer(origin))) {
      res.writeHead(400).end('Unexpected callback.');
      return;
    }
    if(query.has('error') || query.getAll('code').length!==1 || !query.get('code')) {
      res.writeHead(400).end('Authorization cancelled. You can close this tab.');
      reject(Error('Turnkey authorization cancelled.'));
      return;
    }
    res.end('Authorization received. Return to your terminal to check the result.');
    resolve(query.get('code'));
  }
  // The registered hostname is localhost. Reserve both loopback addresses
  // before printing the link so the browser can safely use either family.
  let timer;
  try {
    for(const host of ['127.0.0.1','::1']) {
      const server=createServer(callbackHandler);
      server.listen({host,port,ipv6Only:host==='::1'});
      try {await once(server,'listening');}
      catch(error) {
        if(host==='::1' && ['EAFNOSUPPORT','EADDRNOTAVAIL'].includes(error.code)) continue;
        throw error;
      }
      servers.push(server);
    }
    timer=setTimeout(()=>reject(Error('Turnkey login timed out.')),300_000);
    console.error('Open this link in a browser on this computer to authorize Turnkey:\n'+url.href);
    return await promise;
  } finally {
    clearTimeout(timer);
    for(const server of servers) server.close();
  }
}

export async function login(origin,port,write=false) {
  if(!Number.isInteger(port) || port<1024 || port>65535)
    throw Error('Pass --callback-port with the fixed localhost port configured by your host (1024–65535).');
  const redirect='http://localhost:'+port+'/callback';
  const client=await post(origin,'register',{redirect_uris:[redirect],token_endpoint_auth_method:'none'});
  if(!client?.client_id || client.token_endpoint_auth_method!=='none' ||
      client.redirect_uris?.length!==1 || client.redirect_uris[0]!==redirect)
    throw Error('Unexpected OAuth registration.');
  const verifier=secret();
  const url=new URL(issuer(origin)+'/authorize');
  url.search=new URLSearchParams({
    client_id:client.client_id,redirect_uri:redirect,resource:origin+'/mcp',response_type:'code',
    scope:write?'turnkey:read turnkey:write':'turnkey:read',state:secret(),
    code_challenge_method:'S256',code_challenge:hash(verifier)
  });
  const code=await receiveCode(port,url);
  const grant=await exchange(origin,client.client_id,
    {grant_type:'authorization_code',redirect_uri:redirect,code_verifier:verifier,code});
  await locked(origin,async (prior,save)=>{
    await save(grant);
    if(prior) await revoke(prior).catch(()=>console.error('Could not revoke the previous grant. Revoke it on the account server.'));
  });
  return {origin,scope:grant.scope};
}

function revoke(grant) {
  return post(grant.origin,'revoke',new URLSearchParams({
    client_id:grant.clientId,token:grant.refreshToken,token_type_hint:'refresh_token'
  }));
}
export function logout(origin) {
  return locked(origin,async grant=>{
    if(grant) {
      await revoke(grant);
      await unlink(credentialsFile(origin));
    }
    return {origin,loggedOut:true};
  });
}

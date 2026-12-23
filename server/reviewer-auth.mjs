import {browserBrand} from '../shared/browser-brand.mjs';
import {signInPath} from '../shared/project-links.mjs';
import {reviewerSubjectPrefix} from '../shared/reviewer.mjs';
import {readOAuthBody} from './oauth-body.mjs';

const signIn = '/auth/reviewer', home = signIn+'/home';
const cookieName = '__Host-turnkey-reviewer';
const lifetime = 8 * 3600;
const cookie = (value,seconds) => cookieName+'='+value+'; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age='+seconds;
const headers = {'Cache-Control':'private, no-store','Referrer-Policy':'strict-origin',
  'X-Content-Type-Options':'nosniff','X-Robots-Tag':'noindex, nofollow'};
const reject = status => new Response(null,{status,headers});
const redirect = (destination,value) => new Response(null,{status:303,headers:{
  ...headers, Location:destination, ...(value && {'Set-Cookie':value}),
}});
const escape = value => value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  .replaceAll('"','&quot;').replaceAll("'",'&#39;');
const hex = bytes => Array.from(bytes,b => b.toString(16).padStart(2,'0')).join('');
const digest = async value => hex(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))));
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function matches(left,right) {
  if (!validDigest(left) || !validDigest(right)) return false;
  let diff = 0;
  for (let i=0; i<64; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

async function sessionDigest(request) {
  const tokens = (request.headers.get('Cookie') || '').split(';').map(part=>part.trim())
    .filter(part=>part.startsWith(cookieName+'='));
  const value = tokens.length === 1 && tokens[0].slice(cookieName.length+1);
  return validDigest(value) ? digest(value) : null;
}

// Only the account issuer can be resumed. Never redirect to a raw input URL.
function destination(fields,origin) {
  if (!fields.has('returnTo')) return home;
  const path = fields.get('returnTo');
  if (fields.getAll('returnTo').length !== 1 || path.length > 8192 ||
      !/^\/oauth\/account\/authorize\?[^\\#\x00-\x20\x7f]+$/.test(path)) return null;
  const url = URL.parse(path,origin);
  return url?.origin === origin && url.pathname === '/oauth/account/authorize' ? url.pathname+url.search : null;
}

function page(destination, status=200) {
  const oauth = destination !== home;
  const title = oauth ? 'Sign in to Turnkey' : 'Reviewer sign-in';
  const normal = oauth ? '<a class="home-primary" href="'+escape(signInPath(destination))+'">Continue with Google</a>' : '';
  const back = oauth ? '<input type="hidden" name="returnTo" value="'+escape(destination)+'">' : '';
  const error = {
    403:'Check the reviewer username and password.',
    409:'An account is already signed in. Use a separate private window for review.',
    429:'Too many attempts. Please wait a minute before trying again.',
    503:'The sample home is unavailable. Try again later.',
  }[status];
  const form = '<form method="post" action="'+signIn+'">'+back+
    '<p><label>Reviewer username <input name="username" autocomplete="username" required></label></p>'+
    '<p><label>Reviewer password <input type="password" name="password" autocomplete="current-password" required></label></p>'+
    '<button class="'+(oauth?'home-secondary':'home-primary')+'" type="submit">Sign in as reviewer</button></form>';
  return new Response('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<title>'+title+' · turnkey.place</title>'+browserBrand+'<link rel="stylesheet" href="/app/house.css">'+
    '<body data-onboarding="consent"><main class="home-content"><h1>'+title+'</h1>'+normal+
    (oauth?'<details class="reviewer-login"'+(error?' open':'')+'><summary>Reviewer sign-in</summary>':'')+
    (error?'<p role="alert">'+error+'</p>':'')+
    (status === 409 ? '' : '<p>Reviewers can see only the synthetic Maple House sample. The original is read-only. If you allow edits, they apply only to a temporary copy.</p>'+form)+
    (oauth?'</details>':'')+
    '</main></body></html>', {status,headers:{...headers,'Content-Type':'text/html; charset=utf-8',
      'Content-Security-Policy':"default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      ...(status===429 && {'Retry-After':'60'})}});
}

// Reviewer sessions are never account sessions. Persist a separate credential
// generation so a disabled or replaced password retires grants across restarts.
export function createReviewerAuth({sql,transaction,env,account,ensureHome,forgetGrants,now=Date.now}) {
  const run = (q,...args) => sql.exec(q,...args);
  const first = (q,...args) => [...run(q,...args)][0];
  const enabled = () => validDigest(env.REVIEWER_PASSWORD_SHA256);
  function retire(prior) {
    if (!prior) return;
    forgetGrants(prior.subject);
    run('DELETE FROM reviewer_sessions');
    run('DELETE FROM reviewer_identity');
  }
  transaction(()=>{
    run('CREATE TABLE IF NOT EXISTS reviewer_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), version TEXT NOT NULL, subject TEXT NOT NULL, attempts INTEGER NOT NULL, reset INTEGER NOT NULL)');
    run('CREATE TABLE IF NOT EXISTS reviewer_sessions(digest TEXT PRIMARY KEY, subject TEXT NOT NULL, expires INTEGER NOT NULL)');
    run('CREATE INDEX IF NOT EXISTS reviewer_expiry ON reviewer_sessions(expires)');
    // A disabled deployment must retire old grants on its first directory
    // request, even when no one visits the reviewer login page.
    if (!enabled()) retire(first('SELECT subject FROM reviewer_identity'));
  });
  let active;
  async function sync() {
    const configured = enabled() ? env.REVIEWER_PASSWORD_SHA256 : null;
    if (active?.configured === configured) return active.subject;
    const version = configured && await digest('turnkey-reviewer-generation:'+configured);
    if (configured !== (enabled() ? env.REVIEWER_PASSWORD_SHA256 : null)) return null;
    const subject = transaction(()=>{
      const prior = first('SELECT subject,version FROM reviewer_identity');
      if (prior && prior.version === version) return prior.subject;
      retire(prior);
      if (!version) return null;
      const subject = reviewerSubjectPrefix+crypto.randomUUID();
      run('INSERT INTO reviewer_identity VALUES(1,?,?,0,0)',version,subject);
      return subject;
    });
    active = {configured,subject};
    return subject;
  }
  const current = subject => enabled() && active?.configured === env.REVIEWER_PASSWORD_SHA256 && active.subject === subject;
  const valid = (key,subject) => current(subject) &&
    Boolean(first('SELECT 1 FROM reviewer_sessions WHERE digest=? AND subject=? AND expires>?',key,subject,now()));
  async function session(request) {
    const key = await sessionDigest(request);
    if (!key) return null;
    const subject = await sync();
    if (!subject || !valid(key,subject)) return null;
    return {subject,reviewer:true,isCurrent:()=>valid(key,subject)};
  }

  async function handle(request) {
    const url = new URL(request.url), origin = env.IDENTITY_ORIGIN;
    const subject = await sync();
    if (!subject || url.origin !== origin) return reject(404);
    const post = request.method === 'POST';
    if (post && request.headers.get('Origin') !== origin) return reject(403);
    if (url.pathname === signIn+'/sign-out') {
      if (!post) return reject(405);
      const key = await sessionDigest(request);
      if (key) run('DELETE FROM reviewer_sessions WHERE digest=?',key);
      return redirect('/',cookie('',0));
    }
    if (url.pathname !== signIn) return reject(404);
    if (!post && request.method !== 'GET') return reject(405);
    if ((post && url.search) || [...url.searchParams.keys()].some(k=>k!=='returnTo')) return reject(400);
    let fields = url.searchParams;
    if (post) {
      if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return reject(415);
      const data = await readOAuthBody(request);
      if (!data) return reject(413);
      fields = new URLSearchParams(await data.text());
      if (fields.getAll('username').length!==1 || fields.getAll('password').length!==1 ||
          fields.size!==(fields.has('returnTo')?3:2)) return reject(400);
    }
    const target = destination(fields,origin);
    if (!target) return reject(400);
    if (await account(request)) return page(target,409);
    if (!post) {
      run('DELETE FROM reviewer_sessions WHERE expires<=?',now());
      return await session(request) ? redirect(target) : page(target);
    }
    // Bound guesses for the single shared credential across browsers, including
    // parallel attempts and object restarts. Store neither IP nor submitted data.
    const time = now();
    if (!first('UPDATE reviewer_identity SET attempts=CASE WHEN reset<=? THEN 1 ELSE attempts+1 END, '+
      'reset=CASE WHEN reset<=? THEN ? ELSE reset END WHERE subject=? AND (reset<=? OR attempts<10) RETURNING 1',
      time,time,time+60000,subject,time)) return page(target,429);
    const password = fields.get('password');
    if (fields.get('username') !== 'reviewer' || !/^[\w-]{43}$/.test(password) ||
        !matches(await digest(password),env.REVIEWER_PASSWORD_SHA256) || !current(subject)) return page(target,403);
    try { await ensureHome(); } catch { return page(target,503); }
    const token = hex(crypto.getRandomValues(new Uint8Array(32))), key = await digest(token);
    const prior = await sessionDigest(request);
    if (!current(subject)) return reject(403);
    transaction(()=>{
      run('DELETE FROM reviewer_sessions WHERE digest=? OR expires<=?',prior,now());
      run('INSERT INTO reviewer_sessions VALUES(?,?,?)',key,subject,now()+lifetime*1000);
    });
    return redirect(target,cookie(token,lifetime));
  }
  return {enabled,session,handle,sync,current};
}

import {accountBrand, browserBrand} from '../shared/browser-brand.mjs';
import {isReviewerSubject} from '../shared/reviewer.mjs';
import {browserRegion} from '../shared/project-region.mjs';

const sessionName = '__Host-turnkey-account';
const legacyName = '__Host-turnkey-editor';
const challengeName = '__Host-turnkey-google';
const challengeLifetime = 600;
const sessionLifetime = 30 * 86400;
const headers = {'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff'};
const cookie = (key, value, seconds) => key + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + seconds;
const failure = status => new Response(
  '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>Sign-in unavailable · turnkey.place</title>' + browserBrand + '<link rel="stylesheet" href="/app/house.css">' +
  '<body data-onboarding="sign-in">' + accountBrand +
  '<main class="home-content"><h1>Sign-in unavailable</h1><a class="home-primary" href="/">Return home</a></main></html>',
  {status, headers:{...headers, 'Content-Type':'text/html; charset=utf-8', 'Content-Security-Policy':"default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; frame-ancestors 'none'"}});
const hex = bytes => Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const hash = async value => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
const challenge = async verifier => btoa(String.fromCharCode(...await hash(verifier)))
  .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

function readCookie(request, key) {
  const matches = (request.headers.get('Cookie') || '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(key + '='));
  if (!matches.length) return undefined;
  const value = matches[0].slice(key.length + 1);
  return matches.length === 1 && /^[a-f0-9]{64}$/.test(value) ? value : null;
}

const tokenDigest = async token => token ? hex(await hash(token)) : null;

export function legacyEditorSessionDigest(request) {
  return tokenDigest(readCookie(request, legacyName));
}

export function accountSessionDigest(request) {
  const token = readCookie(request, sessionName);
  // Version 0.9.1 stored account tokens under the editor cookie name.
  return token === undefined ? legacyEditorSessionDigest(request) : tokenDigest(token);
}

function destination(path, origin) {
  if (!path || path.length > 8192 || !path.startsWith('/') || /[\\\x00-\x1f\x7f]/.test(path)) return '/';
  const url = URL.parse(path, origin);
  if (!url || url.origin !== origin || url.pathname.startsWith('//')) return '/';
  return url.pathname + url.search + url.hash;
}

export function createGoogleAccounts({origin, clientId, clientSecret, sql, transaction, invitations, fetcher = fetch, now = Date.now}) {
  if (!clientId || !clientSecret || new URL(origin).origin !== origin || !origin.startsWith('https://'))
    throw TypeError('Supply a canonical HTTPS origin and Google credentials.');
  const callback = origin + '/auth/google/callback';
  const run = (query, ...args) => sql.exec(query, ...args);
  transaction(() => {
    run('CREATE TABLE IF NOT EXISTS account_profiles (subject TEXT PRIMARY KEY NOT NULL, display_name TEXT NOT NULL)');
    run('CREATE TABLE IF NOT EXISTS account_regions (subject TEXT PRIMARY KEY NOT NULL, region TEXT NOT NULL)');
    // A rolled-back directory still deletes the profile on account removal.
    run(`CREATE TRIGGER IF NOT EXISTS account_regions_forget AFTER DELETE ON account_profiles BEGIN
      DELETE FROM account_regions WHERE subject=OLD.subject;
    END`);
    run('CREATE TABLE IF NOT EXISTS account_logins (digest TEXT PRIMARY KEY, destination TEXT NOT NULL, expires INTEGER NOT NULL)');
    run('CREATE TABLE IF NOT EXISTS account_sessions (digest TEXT PRIMARY KEY, subject TEXT NOT NULL, expires INTEGER NOT NULL)');
    run(`CREATE TABLE IF NOT EXISTS share_session_emails (
      session TEXT PRIMARY KEY REFERENCES account_sessions(digest) ON DELETE CASCADE,
      email_hash TEXT NOT NULL)`);
    run('CREATE INDEX IF NOT EXISTS account_login_expiry ON account_logins(expires)');
    run('CREATE INDEX IF NOT EXISTS account_session_expiry ON account_sessions(expires)');
  });

  function getAccountSession(digest) {
    const [session] = run('SELECT subject FROM account_sessions WHERE digest=? AND expires>?', digest, now());
    return session && !isReviewerSubject(session.subject) ? {subject:session.subject} : null;
  }
  async function account(request) {
    const digest = await accountSessionDigest(request);
    return digest ? getAccountSession(digest) : null;
  }

  async function start(params) {
    const state = random(), verifier = random();
    const login = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    login.search = new URLSearchParams({
      client_id:clientId, redirect_uri:callback, response_type:'code',
      scope:invitations?.shares?.emailEnabled() || invitations?.hasPendingInvitations() ? 'openid email' : 'openid', prompt:'select_account',
      state, code_challenge:await challenge(verifier), code_challenge_method:'S256',
    });
    run('DELETE FROM account_logins WHERE expires<=?', now());
    run('DELETE FROM account_sessions WHERE expires<=?', now());
    run('INSERT INTO account_logins VALUES (?,?,?)', hex(await hash(state + verifier)),
      destination(params.get('returnTo'), origin), now() + challengeLifetime * 1000);
    return new Response(null, {status:303, headers:{
      ...headers, Location:login.href, 'Set-Cookie':cookie(challengeName, verifier, challengeLifetime),
    }});
  }

  // Both identity claims come directly from Google's UserInfo response.
  // The user cannot supply an arbitrary notification address.
  async function googleAccount(code, verifier) {
    const token = await fetcher('https://oauth2.googleapis.com/token', {
      method:'POST', redirect:'manual', body:new URLSearchParams({
        client_id:clientId, client_secret:clientSecret, grant_type:'authorization_code',
        redirect_uri:callback, code, code_verifier:verifier,
      }),
    });
    if (!token.ok) return null;
    const {access_token} = await token.json();
    if (typeof access_token !== 'string' || !access_token) return null;
    const profile = await fetcher('https://openidconnect.googleapis.com/v1/userinfo', {
      redirect:'manual', headers:{Authorization:'Bearer ' + access_token},
    });
    if (!profile.ok) return null;
    const {sub, email, email_verified} = await profile.json();
    if (typeof sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(sub) || isReviewerSubject(sub)) return null;
    const address = email_verified === true && typeof email === 'string' && email.trim().toLowerCase();
    return {subject:sub, email:address, emailHash:address ? hex(await hash(address)) : null};
  }

  async function finish(request, params) {
    const verifier = readCookie(request, challengeName);
    const state = params.get('state');
    if (!verifier || !/^[a-f0-9]{64}$/.test(state) || params.getAll('state').length !== 1) return failure(400);
    const [login] = run('DELETE FROM account_logins WHERE digest=? AND expires>? RETURNING destination',
      hex(await hash(state + verifier)), now());
    if (!login || !params.get('code') || params.getAll('code').length !== 1 || params.has('error')) return failure(400);
    let identity;
    try { identity = await googleAccount(params.get('code'), verifier); }
    catch { return failure(502); }
    if (!identity) return failure(403);
    if (identity.emailHash) invitations?.claimInvitations(identity.subject, identity.emailHash);
    const token = random(), digest = hex(await hash(token));
    // The callback comes from the browser. Keep only its first usable coarse
    // estimate so later sign-ins while traveling cannot replace it.
    const region = browserRegion(request.cf);
    transaction(() => {
      run('INSERT INTO account_sessions VALUES (?,?,?)', digest, identity.subject, now() + sessionLifetime * 1000);
      if (region) {
        run("INSERT OR IGNORE INTO account_profiles VALUES (?, '')", identity.subject);
        run('INSERT OR IGNORE INTO account_regions VALUES (?, ?)', identity.subject, region);
      }
      if (invitations?.shares?.emailEnabled()) {
        invitations.shares.verifyContact(identity.subject,identity.email,identity.emailHash);
        if (identity.emailHash) run('INSERT INTO share_session_emails VALUES(?,?)',digest,identity.emailHash);
      }
    });
    const response = new Response(null, {status:303, headers:{...headers, Location:login.destination}});
    response.headers.append('Set-Cookie', cookie(sessionName, token, sessionLifetime));
    response.headers.append('Set-Cookie', cookie(challengeName, '', 0));
    return response;
  }

  async function handle(request) {
    const url = new URL(request.url);
    if (url.origin !== origin) return failure(404);
    if (url.pathname === '/auth/sign-out') {
      if (request.method !== 'POST' || request.headers.get('Origin') !== origin) return failure(403);
      const [current, previous] = await Promise.all([accountSessionDigest(request), legacyEditorSessionDigest(request)]);
      run('DELETE FROM account_sessions WHERE digest IN (?,?)', current, previous);
      return new Response(null, {status:303, headers:{...headers, Location:'/', 'Set-Cookie':cookie(sessionName, '', 0)}});
    }
    if (request.method !== 'GET') return failure(405);
    if (url.pathname === '/auth/google') return start(url.searchParams);
    if (url.pathname === '/auth/google/callback') return finish(request, url.searchParams);
    return failure(404);
  }

  return {handle, getAccountSession, account};
}

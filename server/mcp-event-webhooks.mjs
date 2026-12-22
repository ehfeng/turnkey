import {canonical} from '../shared/project.mjs';

const utf8 = new TextEncoder();
const minute = 60_000, day = 1440 * minute;
const invalid = () => fail(-32602, 'Invalid webhook subscription parameters.');
function fail(rpcCode, message, data) {
  throw Object.assign(Error(message), {rpcCode, data});
}

function endpoint(value) {
  if (typeof value !== 'string' || value.length > 4096 || !/^https:\/\//i.test(value) ||
      /[\s#\\]/.test(value) || value.split('/')[2].includes('@')) invalid();
  let url;
  try { url = new URL(value); } catch { invalid(); }
  // Require a DNS name. The URL parser also canonicalizes alternate numeric IP spellings.
  const host = url.hostname;
  if (url.username || url.password || !/^[a-z0-9.-]+$/.test(host) || !host.includes('.') ||
      /[.]$|^[\d.]+$|[.](?:localhost|local|internal|home\.arpa)$/.test(host)) invalid();
  return url;
}

export function validateWebhookOrigins(origins) {
  if (!Array.isArray(origins) || origins.some(origin => endpoint(origin).origin !== origin)) invalid();
  return origins;
}

function secretBytes(value) {
  if (typeof value !== 'string' || !/^whsec_[a-zA-Z\d+/]{32,86}={0,2}$/.test(value)) invalid();
  let decoded;
  try { decoded = atob(value.slice(6)); } catch { invalid(); }
  if (decoded.length < 24 || decoded.length > 64 || 'whsec_' + btoa(decoded) !== value) invalid();
  return Uint8Array.from(decoded, char => char.charCodeAt(0));
}

async function sign(secret, text) {
  const key = await crypto.subtle.importKey('raw', secretBytes(secret), {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
  const bytes = await crypto.subtle.sign('HMAC', key, utf8.encode(text));
  return 'v1,' + btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

async function echoed(response, challenge) {
  if (!response.ok || !response.body) return false;
  const reader = response.body.getReader(), bytes = new Uint8Array(4096);
  let used = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if (used + value.length > bytes.length) return false;
      bytes.set(value, used);
      used += value.length;
    }
    const value = JSON.parse(new TextDecoder().decode(bytes.subarray(0, used))).challenge;
    if (typeof value !== 'string' || value.length !== challenge.length) return false;
    let difference = 0;
    for (let i = 0; i < challenge.length; ++i) difference |= challenge.charCodeAt(i) ^ value.charCodeAt(i);
    return difference === 0;
  } catch { return false; }
  finally { reader.cancel().catch(() => {}); }
}

// The host supplies exact trusted HTTPS origins and a public-network-only transport.
// It must enforce DNS/IP restrictions at connect time, also for verification requests.
export function createEventWebhooks({sql, projectId, origins = [], send, now = Date.now, authorize, read, latest, encode, schedule}) {
  const allowed = new Set(validateWebhookOrigins(origins));
  const verified = new Map(), challenges = new Map();
  const rows = (query, ...args) => [...sql.exec(query, ...args)];
  const first = (...args) => rows(...args)[0];
  // Private coordinator storage only. Neither the credentials nor callback URLs
  // belong in project history, event payloads, diagnostics or exported snapshots.
  sql.exec(`CREATE TABLE IF NOT EXISTS mcp_event_webhooks (
    project TEXT, id TEXT, principal TEXT, destination TEXT, name TEXT, arguments TEXT, config TEXT,
    expires INTEGER, position INTEGER, visible INTEGER, due INTEGER, attempts INTEGER, message TEXT, pending INTEGER, generation TEXT,
    PRIMARY KEY(project, id))`);
  const lookup = 'SELECT * FROM mcp_event_webhooks WHERE project=? AND principal=? AND destination=? AND name=? AND arguments=?';
  const remove = (row) => rows('DELETE FROM mcp_event_webhooks WHERE project=? AND id=? AND generation=?', projectId, row.id, row.generation);
  const current = (row) => first('SELECT 1 FROM mcp_event_webhooks WHERE project=? AND id=? AND generation=? AND expires>?',
    projectId, row.id, row.generation, now());

  function subscriptionKey(identity, params) {
    if (typeof identity?.subject !== 'string' || !identity.subject) fail(-32024, 'Forbidden');
    if (!params?.delivery || 'id' in params || !params.name || params.arguments?.projectId !== projectId) invalid();
    const {url} = params.delivery;
    endpoint(url);
    return [canonical([identity.subject, identity.account === true]), url, params.name, canonical(params.arguments)];
  }

  // Sign the exact bytes sent to the receiver. Never expose a response or network
  // exception to callers, even if the callback URL contains a bearer capability.
  async function post(destination, id, config, message, payload, active = () => true) {
    const url = endpoint(destination);
    if (!allowed.has(url.origin)) return 'connection_refused';
    const body = JSON.stringify(payload), time = String(Math.floor(now() / 1000));
    if (utf8.encode(body).length > 256 * 1024) return 413;
    const text = message + '.' + time + '.' + body;
    const signatures = [await sign(config.secret, text)];
    if (config.rotation?.until > now()) signatures.push(await sign(config.rotation.secret, text));
    if (!active()) return 'cancelled';
    const controller = new AbortController();
    let timer;
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve('timeout'); }, 5000);
    });
    async function deliver() {
      // Manual rejects every 3xx below without a second request. Workers
      // before 2026-12-22 throw on redirect:error without a compatibility flag.
      const response = await send(new Request(url, {method:'POST', redirect:'manual', signal:controller.signal, body, headers:{
        'Content-Type':'application/json', 'webhook-id':message, 'webhook-timestamp':time,
        'webhook-signature':signatures.join(' '), 'X-MCP-Subscription-Id':id,
      }}));
      if (payload.type === 'verification' && response.ok) return await echoed(response, payload.challenge) ? 200 : 'challenge_failed';
      response.body?.cancel().catch(() => {});
      return response.status;
    }
    try { return await Promise.race([deliver(), timeout]); }
    catch { return controller.signal.aborted ? 'timeout' : 'connection_refused'; }
    finally { clearTimeout(timer); }
  }

  async function verify(principal, destination, id, config) {
    const key = canonical([principal, destination]), origin = endpoint(destination).origin;
    if (!allowed.has(origin)) invalid();
    for (const [ref, check] of verified) if (check.until <= now()) verified.delete(ref);
    let check = verified.get(key);
    if (!check) {
      let count = challenges.get(origin);
      if (!count || count.until <= now()) {
        count = {uses:0, until:now() + minute};
        challenges.set(origin, count);
      }
      if (++count.uses > 30) fail(-32025, 'Verification limit reached.', {limit:'verification', retryAfterMs:count.until - now()});
      const challenge = crypto.randomUUID();
      check = {until:now() + 5 * minute, result:post(destination, id, config, 'msg_verification_' + crypto.randomUUID(),
        {type:'verification', challenge})};
      verified.set(key, check);
    }
    const status = await check.result;
    if (status === 200) return;
    verified.delete(key);
    const reason = typeof status === 'string' ? status : status >= 500 ? 'http_5xx' : status >= 400 ? 'http_4xx' : 'challenge_failed';
    fail(config.legacy ? -32015 : -32027, 'Callback verification failed.', {reason});
  }

  function checkLimit(principal) {
    const {total, owned} = first('SELECT count(*) total, sum(principal=?) owned FROM mcp_event_webhooks WHERE project=?', principal, projectId);
    if (total >= 128 || owned >= 16) fail(-32025, 'Subscription limit reached.', {limit:'subscriptions'});
  }

  async function subscribe({identity, params, legacy = false, after, truncated = false}) {
    const key = subscriptionKey(identity, params);
    const [principal, destination] = key;
    const {delivery, ttlMs} = params;
    if (Object.keys(params).some(k => !['name','arguments','delivery','_meta','ttlMs','maxAgeMs','cursor'].includes(k)) ||
        delivery.mode !== 'webhook' || Object.keys(delivery).some(k => !['mode','url','secret'].includes(k)) ||
        (ttlMs != null && (!Number.isSafeInteger(ttlMs) || ttlMs < 0))) invalid();
    secretBytes(delivery.secret);
    const config = {identity, legacy, secret:delivery.secret};
    // A refresh can rotate the grant without widening the original audience.
    // Retire a former owner's watch before reusing any cursor or pending POST.
    function lookupWatch() {
      const row = first(lookup + ' AND expires>?', projectId, ...key, now());
      if (!row) return;
      const old = JSON.parse(row.config);
      if (old.identity.owner === true && identity.owner !== true) {
        remove(row);
        fail(-32024, 'Forbidden');
      }
      return {...row, old};
    }
    rows('DELETE FROM mcp_event_webhooks WHERE project=? AND expires<=?', projectId, now());
    const initial = lookupWatch();
    if (!initial) checkLimit(principal);
    const digest = await crypto.subtle.digest('SHA-256', utf8.encode(canonical(key)));
    const id = 'sub_' + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    await verify(principal, destination, id, config);
    const previous = lookupWatch();
    // Do not let an outstanding refresh recreate a cancelled subscription.
    if (initial?.expires > now() && !previous) fail(-32023, 'Subscription not found.', {kind:'subscription'});
    if (previous) {
      const {old} = previous;
      config.identity = {...identity, owner:old.identity.owner === true};
      if (old.secret !== config.secret) config.rotation = {secret:old.secret, until:now() + 5 * minute};
      else if (old.rotation?.until > now()) config.rotation = old.rotation;
    } else checkLimit(principal);
    // A refresh may race a retry. Keep its watermark and message ID, and
    // invalidate any in-flight result belonging to the previous registration.
    const expires = now() + Math.min(day, Math.max(1000, ttlMs ?? day));
    const position = previous?.position ?? after, generation = crypto.randomUUID();
    const visible = previous?.visible ?? after;
    rows(`INSERT OR REPLACE INTO mcp_event_webhooks
      (project,id,principal,destination,name,arguments,config,expires,position,visible,due,attempts,message,pending,generation)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, projectId, id, ...key, JSON.stringify(config), expires, position, visible,
      previous?.due ?? 0, previous?.attempts ?? 0, previous?.message ?? null, previous?.pending ?? null, generation);
    try { await schedule(nextDeadline()); }
    catch (error) {
      remove({id, generation});
      throw error;
    }
    return {id, refreshBefore:new Date(expires).toISOString(), cursor:encode(visible), truncated:!previous && truncated};
  }

  function unsubscribe({identity, params, legacy = false}) {
    const key = subscriptionKey(identity, params);
    if (Object.keys(params.delivery).some(k => k !== 'url' && k !== 'mode') ||
        (params.delivery.mode !== undefined && params.delivery.mode !== 'webhook') ||
        Object.keys(params).some(k => !['name','arguments','delivery','_meta'].includes(k))) invalid();
    const row = first(lookup, projectId, ...key);
    if (row) remove(row);
    if (!legacy && (!row || row.expires <= now())) fail(-32023, 'Subscription not found.', {kind:'subscription'});
    return {};
  }

  function nextDeadline() {
    return first(`SELECT min(CASE WHEN position < ? THEN min(expires, max(?, due)) ELSE expires END) deadline
      FROM mcp_event_webhooks WHERE project=?`, latest(), now(), projectId).deadline;
  }

  // Read one matching event per subscription per alarm. A serial watermark
  // avoids acknowledging later events before earlier retries have settled.
  async function deliver(row) {
    if (!allowed.has(endpoint(row.destination).origin)) return remove(row);
    const config = JSON.parse(row.config);
    let auth;
    try { auth = await authorize(config.identity); }
    catch {
      rows('UPDATE mcp_event_webhooks SET due=? WHERE project=? AND id=? AND generation=?', now() + 30_000, projectId, row.id, row.generation);
      return;
    }
    if (!current(row)) return;
    let event;
    if (auth && auth.subject === config.identity.subject) {
      try {
        [event] = read({...auth, name:row.name, requestId:JSON.parse(row.arguments).requestId, after:row.position, limit:1});
      } catch (error) {
        if (![401, 403, 404].includes(error.status)) throw error;
        auth = null;
      }
    }
    if (!auth || auth.subject !== config.identity.subject) {
      remove(row);
      if (!config.legacy) await post(row.destination, row.id, config, 'msg_terminated_' + crypto.randomUUID(),
        {type:'terminated', error:{code:-32024, message:'Forbidden', data:{reason:'Access revoked'}}});
      return;
    }
    // Mark the scan complete without revealing unrelated activity through
    // a changed cursor on refresh. Only matching events advance that cursor.
    if (!event) return advance(row, latest(), row.visible);
    const {ordinal, eventId, name, timestamp, data} = event;
    const attempts = ordinal === row.pending ? row.attempts : 0;
    // The draft ChatGPT profile identifies a POST by eventId. The beta
    // assigns a fresh independent ID to each (subscription, event) pair.
    const message = config.legacy ? eventId : ordinal === row.pending ? row.message : 'msg_' + crypto.randomUUID();
    rows('UPDATE mcp_event_webhooks SET message=?, pending=? WHERE project=? AND id=? AND generation=?',
      message, ordinal, projectId, row.id, row.generation);
    const status = await post(row.destination, row.id, config, message, {eventId, name, timestamp, data, cursor:encode(ordinal)}, () => current(row));
    // SEP-3415 treats 410 and 413 as rejections of this delivery only.
    if ((status >= 200 && status < 300) || status === 410 || status === 413 || attempts >= 4) return advance(row, ordinal, ordinal);
    rows('UPDATE mcp_event_webhooks SET attempts=?,due=? WHERE project=? AND id=? AND generation=?',
      attempts + 1, now() + 5000 * 2 ** attempts, projectId, row.id, row.generation);
  }

  function advance(row, position, visible) {
    rows(`UPDATE mcp_event_webhooks SET position=?, visible=?, due=0, attempts=0, pending=NULL, message=NULL
      WHERE project=? AND id=? AND generation=?`, position, visible, projectId, row.id, row.generation);
  }

  let running;
  async function dispatch() {
    if (running) return running;
    running = (async () => {
      rows('DELETE FROM mcp_event_webhooks WHERE project=? AND expires<=?', projectId, now());
      const waiting = rows(`SELECT * FROM mcp_event_webhooks WHERE project=? AND position<? AND due<=?
        ORDER BY position,id LIMIT 12`, projectId, latest(), now());
      for (let i = 0; i < waiting.length; i += 4) await Promise.all(waiting.slice(i, i + 4).map(deliver));
    })().finally(() => { running = undefined; });
    return running;
  }

  return {subscribe, unsubscribe, dispatch, nextDeadline};
}

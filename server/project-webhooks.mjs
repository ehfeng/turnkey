import { projectError, required } from '../shared/project.mjs';

const encoder = new TextEncoder();
const signatureInput = (id,time,body) => encoder.encode(JSON.stringify([id,time,body]));

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
}

// Only deployment-supplied subscription records determine destinations and keys.
export function projectWebhooks({store,sql,subscriptions=[],send,now=Date.now}) {
  const {projectId} = store;
  const configs = new Map();
  for (const sub of subscriptions) {
    const id = required(sub.id,'subscription ID');
    const url = new URL(sub.url);
    if (configs.has(id) || url.protocol !== 'https:' || url.username || url.password || url.hash ||
        typeof sub.secret !== 'string' || encoder.encode(sub.secret).length < 32 ||
        !Array.isArray(sub.types) || !sub.types.length || !sub.types.every(x => typeof x === 'string' && x)) {
      throw new TypeError('Use a unique subscription ID, HTTPS endpoint, signing secret and explicit event types.');
    }
    configs.set(id,{...sub,url:url.href,key:hmacKey(sub.secret)});
  }
  if (configs.size && typeof send !== 'function') throw new TypeError('Configured webhook subscriptions require a delivery transport.');
  sql.exec('CREATE TABLE IF NOT EXISTS project_delivery_cursors(project TEXT, subscription TEXT, cursor INTEGER NOT NULL, PRIMARY KEY(project,subscription))');
  sql.exec('CREATE TABLE IF NOT EXISTS project_deliveries(project TEXT, subscription TEXT, event TEXT, state TEXT NOT NULL, attempts INTEGER NOT NULL, next_attempt INTEGER NOT NULL, response_status INTEGER, PRIMARY KEY(project,subscription,event))');
  const first = (q,...args) => Array.from(sql.exec(q,...args))[0];
  const advance = (id,cursor) => sql.exec('INSERT INTO project_delivery_cursors VALUES(?,?,?) ON CONFLICT(project,subscription) DO UPDATE SET cursor=MAX(cursor,excluded.cursor)',projectId,id,cursor);

  async function dispatch({limit=50}={}) {
    let delivered=0, failed=0;
    for (const sub of configs.values()) {
      const cursor = first('SELECT cursor FROM project_delivery_cursors WHERE project=? AND subscription=?',projectId,sub.id)?.cursor ?? 0;
      const {events} = store.events({cursor,limit});
      for (const event of events) {
        if (!sub.types.includes(event.type) || (sub.branch && event.branch !== sub.branch) ||
            (sub.roomId && !event.roomIds?.includes(sub.roomId))) {
          advance(sub.id,event.cursor);
          continue;
        }
        const state = first('SELECT state,next_attempt FROM project_deliveries WHERE project=? AND subscription=? AND event=?',projectId,sub.id,event.id);
        if (state?.state === 'delivered') { advance(sub.id,event.cursor); continue; }
        if (state && state.next_attempt > now()) break;
        const time = String(now());
        const body = JSON.stringify(event);
        const bytes = new Uint8Array(await crypto.subtle.sign('HMAC',await sub.key,signatureInput(sub.id,time,body)));
        const digest = Array.from(bytes,b => b.toString(16).padStart(2,'0')).join('');
        let status;
        try {
          const response = await send(new Request(sub.url,{method:'POST',redirect:'error',headers:{
            'Content-Type':'application/json','Turnkey-Subscription':sub.id,
            'Turnkey-Timestamp':time,'Turnkey-Signature':digest,
          },body}));
          status = response.status;
        } catch { status = 0; }
        const ok = status >= 200 && status < 300;
        // Monotonic success handles overlapping ticks and restart after a sent request.
        sql.exec(`INSERT INTO project_deliveries VALUES(?,?,?,?,1,?,?) ON CONFLICT(project,subscription,event)
          DO UPDATE SET attempts=attempts+1,state=excluded.state,next_attempt=excluded.next_attempt,response_status=excluded.response_status
          WHERE project_deliveries.state!='delivered'`,projectId,sub.id,event.id,ok?'delivered':'retrying',ok?0:now()+5000,status);
        if (!ok) { failed++; break; }
        advance(sub.id,event.cursor);
        delivered++;
      }
    }
    return {delivered,failed};
  }

  async function verify(request,body) {
    const sub = configs.get(request.headers.get('Turnkey-Subscription'));
    const time = request.headers.get('Turnkey-Timestamp');
    const signature = request.headers.get('Turnkey-Signature') ?? '';
    const deny = () => {throw projectError(401,'invalid_webhook','A valid recent webhook signature is required.');};
    if (!sub || !/^\d+$/.test(time ?? '') || Math.abs(now()-Number(time))>300_000 || !/^[a-f\d]{64}$/.test(signature)) deny();
    const bytes = Uint8Array.from(signature.match(/../g),pair=>parseInt(pair,16));
    if (!await crypto.subtle.verify('HMAC',await sub.key,bytes,signatureInput(sub.id,time,body))) deny();
    let event;
    try {event=JSON.parse(body);} catch {throw projectError(400,'invalid_event','Invalid webhook JSON.');}
    if (event?.projectId !== projectId) throw projectError(403,'project_mismatch','Webhook event belongs to a different project.');
    return event;
  }

  function deliveries({eventId}) {
    return {projectId,eventId,deliveries:Array.from(sql.exec('SELECT subscription,state,attempts,next_attempt AS nextAttempt,response_status AS responseStatus FROM project_deliveries WHERE project=? AND event=? ORDER BY subscription',projectId,eventId))};
  }
  return {dispatch,verify,deliveries};
}

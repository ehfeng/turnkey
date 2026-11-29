import test from 'node:test';
import assert from 'node:assert/strict';
import {createBranchSession} from '../preview/branch-session.mjs';
import {createBranchSubscriptions} from '../server/branch-subscriptions.mjs';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const memory = () => {
  const entries = new Map();
  return {getItem:key=>entries.get(key), setItem:(key,v)=>entries.set(key,v), removeItem:key=>entries.delete(key)};
};
function fixture() {
  const revisions = [{projectId:'p',id:'r0',state:{total:0}}], changes = [], receipts = new Map(), writes = [];
  let offline = false, lost = false, expire = false;
  const projectId = 'p', branch = 'main', storage = memory();
  const page = cursor => ({projectId,branch,changes:changes.slice(+cursor.slice(1)),nextCursor:'c'+changes.length,hasMore:false});
  const snapshot = () => ({projectId,branch,revisionId:revisions.at(-1).id,revision:revisions.at(-1),cursor:'c'+changes.length});
  async function fetch(url,opt) {
    if (offline) throw new Error('Offline');
    const {pathname,searchParams} = new URL(url);
    if (pathname.endsWith('/snapshot')) return Response.json(snapshot());
    if (pathname.endsWith('/changes')) {
      if (expire) { expire = false; return Response.json({error:{code:'cursor_expired',message:'Expired'}},{status:410}); }
      return Response.json(page(searchParams.get('cursor')));
    }
    if (pathname.includes('/revisions/')) return Response.json(revisions.find(r => r.id===pathname.split('/').at(-1)));
    assert.ok(pathname.endsWith('/edits'));
    const input = JSON.parse(opt.body);
    writes.push(input);
    if (input.edits[0].conflict) return Response.json({error:{code:'edit_conflict',message:'Expired wall'}},{status:409});
    if (!receipts.has(input.operationId)) {
      const previous = revisions.at(-1), id = 'r'+revisions.length;
      revisions.push({projectId,id,state:{total:previous.state.total+input.edits[0].delta}});
      changes.push({previousRevisionId:previous.id,revisionId:id,cursor:'c'+changes.length,operationId:input.operationId});
      receipts.set(input.operationId,{revisionId:id});
    }
    if (lost) { lost = false; throw new Error('Lost acknowledgement'); }
    return Response.json(receipts.get(input.operationId));
  }
  let seq = 0;
  const open = opts => createBranchSession({projectId,branch,editorId:'member',baseUrl:'https://house.test/',storage,
    makeId:()=>'op'+ ++seq,fetch,WebSocket:null,...opts});
  return {open,storage,fetch,snapshot,page,writes,changes,revisions,setOffline:v=>{offline=v;},lose:()=>{lost=true;},expire:()=>{expire=true;}};
}

test('offline edits survive reload, an external write and a lost acknowledgement in causal order', async () => {
  const f=fixture(); let editor=f.open();
  await editor.refresh(); f.setOffline(true);
  await assert.rejects(editor.submit([{delta:2}],'place'),/Offline/);
  await assert.rejects(editor.submit([{delta:3}],'move'),/Offline/);
  const original=editor.state().pending.map(p=>p.request);
  assert.deepEqual(original[1].dependsOnOperationIds,[original[0].operationId]);
  editor.stop(); f.setOffline(false); editor=f.open();
  const other=f.open({editorId:'other'}); await other.refresh(); await other.submit([{delta:10}]);
  f.lose(); await assert.rejects(editor.refresh(),/Lost acknowledgement/);
  assert.deepEqual(editor.state().pending.map(p=>p.request),original);
  f.expire(); await editor.refresh();
  assert.equal(editor.state().revision.state.total,15); assert.deepEqual(editor.state().pending,[]);
  assert.deepEqual(f.writes.slice(-3),[original[0],original[0],original[1]]);
});

test('explicit draft base and consecutive save receipts stay bound to their respective operation', async () => {
  const f=fixture(), session=f.open(); await session.refresh();
  const a=session.submit([{delta:1}],'one'), b=session.submit([{delta:2}],'two');
  assert.deepEqual(await Promise.all([a,b]),[{revisionId:'r1'},{revisionId:'r2'}]);
  await assert.rejects(session.submit([{conflict:true}],'deleted wall',{baseRevisionId:'r0'}),/Expired wall/);
  assert.equal(session.state().pending[0].request.baseRevisionId,'r0');
  assert.equal(session.state().pending[0].conflict.code,'edit_conflict');
});

test('large recoverable snapshots do not prevent small offline writes from being persisted',async()=>{
  const f=fixture(), backing=memory();
  const storage={...backing,setItem(key,value){if(key.endsWith(':snapshot'))throw Error('Quota exceeded');backing.setItem(key,value);}};
  const s=f.open({storage});await s.refresh(); f.setOffline(true);
  await assert.rejects(s.submit([{delta:1}]),/Offline/);
  assert.equal(f.open({storage}).state().pending.length,1);
});

test('subscription catches the handshake race and stops sending after membership revocation', async () => {
  let access=true; const entries=[];
  const hub=createBranchSubscriptions(async (_request,branch,cursor) => {
    if (!access) throw Object.assign(new Error('revoked'),{status:403});
    return {projectId:'p',branch,changes:entries.slice(+cursor),nextCursor:String(entries.length),hasMore:false};
  });
  const attach=await hub.prepare({},'main','0');
  entries.push({revisionId:'first'});
  class Socket extends EventTarget {
    sent=[]; send(v){this.sent.push(JSON.parse(v));}
    close(code){this.code=code;this.dispatchEvent(new Event('close'));}
  }
  const socket=new Socket(); attach(socket); await tick();
  assert.deepEqual(socket.sent[0].changes,[{revisionId:'first'}]);
  access=false; entries.push({revisionId:'private'});hub.notify({branch:'main'});await tick();
  assert.equal(socket.code,1008);assert.equal(socket.sent.length,1);
});

test('project change patches reconstruct record order, nested edits and escaped object IDs', async()=>{
  const {applyProjectPatch}=await import('../shared/project-patch.mjs');
  const {diffProjectStates}=await import('../shared/project-merge.mjs');
  const initial={pins:[{id:'a/b~',notes:{'$order':'old'}},{id:'b',price:4}],room:'r'};
  const next={pins:[{id:'c',notes:'new'},{id:'a/b~',notes:{'$order':'new'}}],source:null};
  assert.deepEqual(applyProjectPatch(initial,diffProjectStates(initial,next)),next);
  assert.equal(initial.pins.length,2); assert.equal(initial.pins[0].notes.$order,'old');
});

test('cache-only refresh announces the validated revision once and queued writes carry their editor', async () => {
  const f = fixture(), first = f.open();
  await first.refresh();
  first.stop();
  const seen = [], headers = [];
  const reopened = f.open({onChange: state => seen.push(state),fetch:(url,options)=>{
    if (options.body) headers.push(options.headers['X-Turnkey-Editor']);
    return f.fetch(url,options);
  }});
  await reopened.refresh();
  await reopened.refresh();
  assert.deepEqual(seen.map(state=>state.revision.id),['r0']);
  await reopened.submit([{delta:1}]);
  assert.deepEqual(headers,['member']);
});

test('explicit correction preserves dependent drafts through reload and mints new operation identities', async () => {
  const f = fixture();
  let session = f.open();
  await session.refresh();
  f.setOffline(true);
  for (const edit of [{conflict:true},{delta:2},{delta:3}]) await assert.rejects(session.submit([edit]),/Offline/);
  const [one,two,three] = session.state().pending.map(item=>item.request);
  f.setOffline(false);
  await assert.rejects(session.refresh(),/Expired wall/);
  assert.deepEqual(await session.replace(one.operationId,[{delta:1}],{baseRevisionId:'r0'}),{revisionId:'r1'});
  session.stop();
  session = f.open();
  await session.refresh();
  assert.deepEqual(session.state().pending.map(item=>item.request),[two,three]);
  assert.ok(session.state().pending.every(item=>item.conflict.code==='dependency_changed'));
  await session.discard(two.operationId);
  assert.deepEqual(session.state().pending.map(item=>item.request),[three]);
  await session.replace(three.operationId,three.edits,{baseRevisionId:'r1'});
  assert.equal(session.state().revision.state.total,4);
  assert.equal(f.writes.length,3);
  assert.equal(new Set(f.writes.map(item=>item.operationId)).size,3);
});

test('unchanged HTTP fallback reuses an authenticated empty cursor page with its ETag', async () => {
  const f = fixture(), seen = [];
  const session = f.open({fetch:async(url,options)=>{
    if (!new URL(url).pathname.endsWith('/changes')) return f.fetch(url,options);
    const tag=options.headers['If-None-Match'];
    seen.push(tag);
    return tag ? new Response(null,{status:304}) : Response.json(f.page('c0'),{headers:{ETag:'"unchanged"'}});
  }});
  await session.refresh(); await session.refresh(); await session.refresh();
  assert.deepEqual(seen,[undefined,'"unchanged"']);
  assert.equal(session.state().cursor,'c0');
});

test('one authorized branch socket can join isolated board and walkthrough rooms', async () => {
  const hub=createBranchSubscriptions(async (_r,branch,cursor)=>({projectId:'p',branch,changes:[],nextCursor:cursor,hasMore:false}));
  class Socket extends EventTarget {
    sent=[];send(data){this.sent.push(JSON.parse(data));}
    close(){this.dispatchEvent(new Event('close'));}
    input(message){this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(message)}));}
  }
  const a=new Socket(), b=new Socket();
  (await hub.prepare({},'main','c0'))(a);
  (await hub.prepare({},'main','c0'))(b);
  for (const socket of [a,b]) for (const topic of ['board','walkthrough']) {
    socket.input({type:'presence-join',room:'kitchen',name:'Member',topic});
    await tick();
  }
  const peers = a.sent.filter(frame=>frame.type==='presence-peer');
  assert.equal(peers.length,2);
  const board = peers.find(frame=>!frame.topic), walk = peers.find(frame=>frame.topic==='walkthrough');
  assert.notEqual(board.peer,walk.peer);
  const signal = {description:{type:'offer',sdp:'fixture'}};
  a.input({type:'presence-signal',topic:'walkthrough',to:board.peer,signal});
  await tick(); assert.ok(!b.sent.some(frame=>frame.type==='presence-signal'));
  a.input({type:'presence-signal',topic:'walkthrough',to:walk.peer,signal});
  await tick(); assert.equal(b.sent.at(-1).topic,'walkthrough');
  a.input({type:'presence-leave',topic:'walkthrough'});
  await tick(); assert.equal(b.sent.at(-1).topic,'walkthrough');
  a.input({type:'presence-signal',to:board.peer,signal});
  await tick(); assert.equal(b.sent.at(-1).type,'presence-signal'); assert.equal(b.sent.at(-1).topic,undefined);
  a.close(); b.close();
});

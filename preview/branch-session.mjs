import {applyProjectPatch} from '../shared/project-patch.mjs';

// One instance per authenticated editor, tab and live branch. The host provides
// session-scoped storage, so two open tabs can independently submit offline.
export function createBranchSession({
  projectId, branch, storage, editorId, fetch: fetcher = globalThis.fetch,
  WebSocket: Socket = globalThis.WebSocket, baseUrl = globalThis.location?.href,
  makeId = () => crypto.randomUUID(), onChange = () => {}, onError = () => {},
}) {
  if (!projectId || !branch || !editorId) throw new Error('Select a project, branch and authenticated editor.');
  const key = 'turnkey:branch-sync:' + JSON.stringify([projectId, editorId, branch]);
  const root = new URL('/api/projects/' + encodeURIComponent(projectId) + '/', baseUrl);
  const route = 'branches/' + encodeURIComponent(branch) + '/';
  let local = {revision:null, cursor:null, pending:[]};
  const stored = storage?.getItem(key);
  if (stored) local.pending = JSON.parse(stored);
  // A snapshot may be far larger than sessionStorage. It is recoverable from
  // the server; only submitted work is essential to offline durability.
  try {
    const cached = JSON.parse(storage?.getItem(key + ':snapshot') ?? 'null');
    if (cached?.revision?.projectId === projectId && cached.cursor) Object.assign(local, cached);
  } catch { /* Fetch a consistent snapshot when next online. */ }
  const receipts = new Map();
  let announced = false;
  let stopped = false, socket, busy = Promise.resolve(), pushing = false, nextConnect = 0, attempts = 0;
  const topics = new Map();
  function signal(message) { if (socket && pushing) socket.send(JSON.stringify(message)); }
  function presenceTopic(topic) {
    if (topics.has(topic)) return topics.get(topic).api;
    const listeners = new Set();
    let membership = null;
    const send = frame => signal(topic === 'board' ? frame : {...frame,topic});
    const dispatch = event => { for (const listener of listeners) listener(event); };
    const join = () => { if (membership) send({type:'presence-join',...membership}); };
    const api = {
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      join(room,name) {
        if (membership?.room === room && membership?.name === name) return;
        membership = room ? {room,name} : null;
        dispatch({type:'presence-disconnect'});
        if (membership) join(); else send({type:'presence-leave'});
      },
      signal(to,data) { send({type:'presence-signal',to,signal:data}); },
    };
    topics.set(topic,{api,join,dispatch});
    return api;
  }
  const disconnected = () => { for (const topic of topics.values()) topic.dispatch({type:'presence-disconnect'}); };
  const state = () => structuredClone(local);
  const update = patch => {
    if (stopped) return;
    const next = {...local, ...patch};
    if (Object.hasOwn(patch, 'pending')) {
      try { storage?.setItem(key, JSON.stringify(next.pending)); }
      catch {
        storage?.removeItem(key + ':snapshot');
        storage?.setItem(key, JSON.stringify(next.pending));
      }
    }
    if (Object.hasOwn(patch, 'revision')) {
      try { storage?.setItem(key + ':snapshot', JSON.stringify({revision:next.revision,cursor:next.cursor})); }
      catch { storage?.removeItem(key + ':snapshot'); }
    }
    local = next;
    announced = true;
    onChange(state());
  };
  function schedule(action) {
    const next = busy.then(() => stopped ? undefined : action());
    busy = next.catch(() => {});
    return next;
  }
  let emptyPage = null;
  async function http(path, body, conditional = false) {
    const response = await fetcher(new URL(path, root).href, {method:body ? 'POST' : 'GET', credentials:'same-origin',
      headers:body ? {'Content-Type':'application/json','X-Turnkey-Editor':encodeURIComponent(editorId)} :
        conditional && emptyPage?.path === path ? {'If-None-Match':emptyPage.etag} : {},
      body:body && JSON.stringify(body),cache:'no-store'});
    if (conditional && response.status === 304 && emptyPage?.path === path) return emptyPage.page;
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error?.message ?? result.error ?? 'Project request failed.'),
      {status:response.status, code:result.error?.code ?? result.code, details:result.error?.details ?? {}});
    if (conditional) {
      const etag = response.headers.get('ETag');
      emptyPage = etag && result.changes?.length === 0 && !result.hasMore ? {path,etag,page:result} : null;
    }
    return result;
  }
  async function snapshot() {
    const data = await http(route + 'snapshot');
    if (data.projectId !== projectId || data.branch !== branch || !data.cursor || data.revisionId !== data.revision?.id) {
      throw new Error('Invalid branch snapshot.');
    }
    update({revision:data.revision, cursor:data.cursor});
  }
  async function applyPage(page) {
    if (page.projectId !== projectId || page.branch !== branch || !Array.isArray(page.changes)) throw new Error('Invalid branch changes.');
    if (!page.changes.length) return;
    let previous = local.revision.id, revision = local.revision;
    for (const change of page.changes) {
      if (change.previousRevisionId !== previous) { await snapshot(); return; }
      previous = change.revisionId;
      const patch = change.patch;
      if (revision && patch?.revision?.id === previous && patch.revision.projectId === projectId && Array.isArray(patch.changes)) {
        try { revision = {...patch.revision,state:applyProjectPatch(revision.state,patch.changes)}; }
        catch { revision = null; }
      } else revision = null;
    }
    revision ??= await http('revisions/' + encodeURIComponent(previous));
    if (revision.id !== previous || revision.projectId !== projectId) throw new Error('Invalid exact project revision.');
    update({revision, cursor:page.nextCursor});
  }
  async function catchUp() {
    if (!local.cursor || !local.revision) return snapshot();
    try {
      let page;
      do {
        page = await http(route + 'changes?' + new URLSearchParams({cursor:local.cursor,limit:'50',includePatch:'true'}),undefined,true);
        await applyPage(page);
      } while (page.hasMore && !stopped);
    } catch (error) {
      if (error.code === 'cursor_expired') return snapshot();
      throw error;
    }
  }
  async function flush() {
    let last;
    while (!stopped && local.pending.length) {
      const item = local.pending[0];
      if (item.conflict) break;
      try { last = await http('edits', item.request); }
      catch (error) {
        if (error.code !== 'editor_changed' && [400,409,422].includes(error.status)) {
          update({pending:local.pending.map(p => p === item ? {...p, conflict:{code:error.code,message:error.message,details:error.details}} : p)});
        }
        throw error;
      }
      // Advance the confirmed view before removing this op or submitting a
      // dependent one. Lost fetches leave an identical request for receipt replay.
      await catchUp();
      if (receipts.has(item.request.operationId)) receipts.set(item.request.operationId, last);
      update({pending:local.pending.slice(1)});
    }
    return last;
  }
  async function deliver(operationId) {
    try {
      if (!receipts.get(operationId)) { await catchUp(); await flush(); }
    } catch (error) {
      if (!receipts.get(operationId)) throw error;
    }
    const result = receipts.get(operationId);
    if (!result) throw new Error('Submission remains pending behind an unresolved edit.');
    return result;
  }
  function connect() {
    if (!Socket || stopped || socket || !local.cursor || Date.now() < nextConnect) return;
    const url = new URL(route + 'subscribe', root);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('cursor', local.cursor);
    const ws = new Socket(url.href);
    socket = ws;
    ws.onopen = () => {
      if (socket !== ws) return;
      pushing = true; attempts = 0;
      for (const topic of topics.values()) topic.join();
    };
    ws.onmessage = event => {
      if (socket !== ws) return;
      let page;
      try { page = JSON.parse(event.data); } catch { return; }
      if (typeof page?.type !== 'string') return;
      if (page.type.startsWith('presence-')) { topics.get(page.topic ?? 'board')?.dispatch(page); return; }
      void schedule(async () => {
        if (socket !== ws) return;
        if (page.type !== 'changes') return;
        if (page.nextCursor === local.cursor) return;
        if (page.fromCursor !== local.cursor) await catchUp();
        else await applyPage(page);
      }).catch(error => { onError(error); ws.close(); });
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null; pushing = false;
      disconnected();
      nextConnect = Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(attempts++, 5));
    };
  }
  // Replacing a rejected request must never send its old dependent drafts on a
  // new base automatically. Preserve each for an explicit review and correction.
  function changePending(operationId, replacement) {
    const affected = new Set([operationId]);
    return local.pending.flatMap(item => {
      if (item.request.operationId === operationId) return replacement ? [{request:replacement}] : [];
      if (!item.request.dependsOnOperationIds?.some(id => affected.has(id))) return [item];
      affected.add(item.request.operationId);
      return [{...item, conflict:{code:'dependency_changed',
        message:'A preceding submission changed. Review this edit against the current revision.',
        details:{operationId}}}];
    });
  }
  return {
    state,
    get pushing() { return pushing; },
    presence: presenceTopic('board'),
    walkthroughPresence: presenceTopic('walkthrough'),
    refresh({force = false} = {}) {
      return schedule(async () => {
        if (force || !pushing || local.pending.length) await catchUp();
        if (stopped) return;
        if (!announced && local.revision) { announced = true; onChange(state()); }
        connect();
        return flush();
      }).catch(error => {
        if (error.status === 401 || error.status === 403) this.pause();
        throw error;
      });
    },
    submit(edits, message = '', {baseRevisionId = local.revision?.id} = {}) {
      if (stopped || !local.revision) throw new Error('Load the branch before saving.');
      if (!Array.isArray(edits) || !edits.length) throw new Error('Supply a nonempty edit batch.');
      const last = local.pending.at(-1)?.request;
      const request = {branch, baseRevisionId, operationId:makeId(), edits:structuredClone(edits), message};
      if (last && last.baseRevisionId === request.baseRevisionId) request.dependsOnOperationIds = [last.operationId];
      update({pending:[...local.pending,{request}]});
      receipts.set(request.operationId, null);
      return schedule(async () => {
        try { return await deliver(request.operationId); }
        finally { receipts.delete(request.operationId); }
      });
    },
    replace(operationId, edits, {baseRevisionId = local.revision?.id} = {}) {
      if (!baseRevisionId || !Array.isArray(edits) || !edits.length) throw new Error('Supply corrected edits and their reviewed base revision.');
      const corrected = structuredClone(edits);
      return schedule(async () => {
        const item = local.pending[0];
        if (!item?.conflict || item.request.operationId !== operationId) throw new Error('Review the first unresolved edit before replacing it.');
        const request = {branch, baseRevisionId, operationId:makeId(), edits:corrected, message:item.request.message};
        update({pending:changePending(operationId,request)});
        // This operation can only be the first queued item. Later independent
        // submissions may also complete, so retain the receipt for this one.
        receipts.set(request.operationId,null);
        try { return await deliver(request.operationId); }
        finally { receipts.delete(request.operationId); }
      });
    },
    discard(operationId) {
      return schedule(() => {
        if (!local.pending.some(item => item.request.operationId === operationId)) return;
        update({pending:changePending(operationId,null)});
      });
    },
    pause() {
      const old = socket; socket = null; pushing = false; old?.close(); disconnected();
    },
    stop() { stopped = true; this.pause(); },
  };
}

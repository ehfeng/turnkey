// Each subscription has its own authority and cursor. All writers wake this hub
// after commit; the saved log is authoritative across crashes and reconnects.
export function createBranchSubscriptions(readChanges) {
  const listeners = new Set(), peers = new Set();

  async function prepare(request, branch, cursor) {
    // Authenticate before upgrading. Read again after registering, so a commit
    // between the handshake and registration cannot fall into a gap.
    await readChanges(request, branch, cursor, 1);
    return socket => {
      let closed = false;
      let running = false;
      let dirty = false;
      const send = message => { if (!closed) socket.send(JSON.stringify(message)); };
      const authorize = () => readChanges(request, branch, cursor, 1);
      const stop = () => {
        if (closed) return;
        closed = true;
        for (const member of memberships.values()) member.close();
        listeners.delete(listener);
      };
      const deny = () => { stop(); socket.close(1008, 'Access denied'); };
      const memberships = new Map();
      const receive = async event => {
        if (closed || typeof event.data !== 'string' || event.data.length > 32_768) return;
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (!message || typeof message !== 'object' || !['presence-join','presence-leave','presence-signal'].includes(message.type)) return;
        const topic = message.topic ?? 'board';
        if (!['board','walkthrough'].includes(topic)) return;
        if (!memberships.has(topic)) {
          const outgoing = topic === 'board' ? send : frame=>send({...frame,topic});
          memberships.set(topic,createLobbyMember({branch,topic,peers,authorize,send:outgoing,deny}));
        }
        await memberships.get(topic).receive(message);
      };
      const listener = {branch, wake: async () => {
        dirty = true;
        if (running || closed) return;
        running = true;
        try {
          while (dirty && !closed) {
            dirty = false;
            const page = await readChanges(request, branch, cursor, 50, true);
            if (closed) break;
            if (page.changes.length) {
              if (socket.bufferedAmount > 256 * 1024) {
                socket.close(1013, 'Resume from your saved cursor');
                stop();
                break;
              }
              socket.send(JSON.stringify({type:'changes', fromCursor:cursor, ...page}));
              cursor = page.nextCursor;
            }
            if (page.hasMore) dirty = true;
          }
        } catch (error) {
          stop();
          const code = error?.status === 401 || error?.status === 403 ? 1008 : error?.status === 410 ? 4009 : 1011;
          socket.close(code, code === 1008 ? 'Access denied' : 'Resume branch subscription');
        } finally { running = false; }
      }};
      socket.addEventListener('close', stop, {once:true});
      socket.addEventListener('error', stop, {once:true});
      socket.addEventListener('message', event => { void receive(event).catch(deny); });
      listeners.add(listener);
      void listener.wake();
      return stop;
    };
  }

  return {
    prepare,
    notify({branch}) {
      for (const listener of listeners) if (listener.branch === branch) void listener.wake();
    },
  };
}

// Each surface joins its own lobby on the existing authenticated subscription.
function createLobbyMember({branch,topic,peers,authorize,send,deny}) {
  let identity = null, generation = 0, closed = false;
  const member = {branch,topic,identity:()=>identity,authorize,send,deny};
  const adjacent = room => [...peers].filter(peer=>peer !== member && peer.branch === branch &&
    peer.topic === topic && peer.identity()?.room === room);
  async function guarded(peer, action) {
    try { await peer.authorize(); action(); }
    catch { peer.deny(); }
  }
  function leave() {
    const old = identity;
    identity = null;
    if (!old) return;
    peers.delete(member);
    for (const peer of adjacent(old.room)) void guarded(peer,()=>{
      if (peer.identity()?.room === old.room) peer.send({type:'presence-left',peer:old.id});
    });
  }
  return {
    close() { closed = true; generation++; leave(); },
    async receive(message) {
      if (message.type === 'presence-leave') { generation++; leave(); return; }
      if (message.type === 'presence-join') {
        const token = ++generation;
        leave();
        if (typeof message.room !== 'string' || !message.room || message.room.length > 1024) return;
        await authorize();
        if (closed || token !== generation) return;
        const same = adjacent(message.room);
        if (same.length >= 2) { send({type:'presence-full'}); return; }
        const self = {id:crypto.randomUUID(),room:message.room,name:String(message.name??'Editor').slice(0,80)};
        identity = self; peers.add(member); send({type:'presence-self',...self});
        for (const peer of same) await guarded(peer,()=>{
          const other = peer.identity();
          if (identity !== self || other?.room !== self.room) return;
          send({type:'presence-peer',peer:other.id,name:other.name,room:self.room});
          peer.send({type:'presence-peer',peer:self.id,name:self.name,room:self.room});
        });
        return;
      }
      const self = identity, signal = message.signal;
      if (!self || !signal || typeof signal !== 'object') return;
      if (!(typeof signal.candidate?.candidate === 'string' ||
        (['offer','answer'].includes(signal.description?.type) && typeof signal.description?.sdp === 'string'))) return;
      const peer = adjacent(self.room).find(peer=>peer.identity()?.id === message.to);
      if (!peer) return;
      await authorize();
      await guarded(peer,()=>{
        if (identity === self && peer.identity()?.id === message.to) peer.send({type:'presence-signal',from:self.id,to:message.to,signal});
      });
    },
  };
}

export function branchSubscriptionRoute(request, projectId) {
  const url = new URL(request.url);
  const match = /^\/api\/projects\/([^/]+)\/branches\/([^/]+)\/subscribe$/.exec(url.pathname);
  if (!match || decodeURIComponent(match[1]) !== projectId) return null;
  const cursor = url.searchParams.get('cursor');
  if (!cursor || url.searchParams.getAll('cursor').length !== 1) {
    throw Object.assign(new Error('Supply the last applied sync cursor.'), {status:400, code:'invalid_cursor'});
  }
  return {branch:decodeURIComponent(match[2]), cursor};
}

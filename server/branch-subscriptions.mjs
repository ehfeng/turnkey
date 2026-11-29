// Each subscription has its own authority and cursor. All writers wake this hub
// after commit; the saved log is authoritative across crashes and reconnects.
export function createBranchSubscriptions(readChanges) {
  const listeners = new Set();

  async function prepare(request, branch, cursor) {
    // Authenticate before upgrading. Read again after registering, so a commit
    // between the handshake and registration cannot fall into a gap.
    await readChanges(request, branch, cursor, 1);
    return socket => {
      let closed = false;
      let running = false;
      let dirty = false;
      let presence = null, lobbyGeneration = 0;
      const send = message => { if (!closed) socket.send(JSON.stringify(message)); };
      // Membership can change while a socket is open. The host rechecks the
      // session before every delivery, including ephemeral signaling.
      const authorize = () => readChanges(request, branch, cursor, 1);
      const guarded = async (other, action) => {
        try { await other.authorize(); action(); }
        catch { other.deny(); }
      };
      const peers = room => [...listeners].filter(peer => peer !== listener && peer.branch === branch && peer.room() === room);
      const leave = () => {
        if (!presence) return;
        const old = presence;
        presence = null;
        for (const peer of peers(old.room)) {
          void guarded(peer, () => { if (peer.room() === old.room) peer.send({type:'presence-left', peer:old.id}); });
        }
      };
      const stop = () => { closed = true; leave(); listeners.delete(listener); };
      const deny = () => { stop(); socket.close(1008, 'Access denied'); };
      const receive = async event => {
        if (closed || typeof event.data !== 'string' || event.data.length > 32_768) return;
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (!message || typeof message !== 'object') return;
        if (message.type === 'presence-join') {
          const generation = ++lobbyGeneration;
          leave();
          if (typeof message.room !== 'string' || !message.room || message.room.length > 1024) return;
          await authorize();
          if (closed || generation !== lobbyGeneration) return;
          const same = peers(message.room);
          if (same.length >= 2) { send({type:'presence-full'}); return; }
          const self = {id:crypto.randomUUID(), room:message.room, name:String(message.name ?? 'Editor').slice(0,80)};
          presence = self;
          send({type:'presence-self', ...self});
          for (const peer of same) await guarded(peer, () => {
            const other = peer.identity();
            if (presence !== self || other?.room !== self.room) return;
            send({type:'presence-peer', peer:other.id, name:other.name, room:self.room});
            peer.send({type:'presence-peer', peer:self.id, name:self.name, room:self.room});
          });
        } else if (message.type === 'presence-leave') {
          lobbyGeneration++; leave();
        } else if (message.type === 'presence-signal' && presence) {
          const self = presence;
          const peer = peers(self.room).find(peer => peer.identity()?.id === message.to);
          const signal = message.signal;
          if (!peer || !signal || typeof signal !== 'object') return;
          if (!(typeof signal.candidate?.candidate === 'string' ||
            (['offer','answer'].includes(signal.description?.type) && typeof signal.description?.sdp === 'string'))) return;
          await authorize();
          await guarded(peer, () => {
            if (presence !== self || peer.identity()?.id !== message.to) return;
            peer.send({type:'presence-signal', from:self.id, to:message.to, signal});
          });
        }
      };
      const listener = {branch, room:() => presence?.room, identity:() => presence, authorize, send, deny, wake: async () => {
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

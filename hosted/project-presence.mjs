import {REVIEW_NAME_MAX_LENGTH} from '../shared/collaboration-protocol.mjs';
import {isAccountIcon} from '../shared/account-icons.mjs';

const only = (object, keys) => object && typeof object === 'object' && !Array.isArray(object) &&
  Object.keys(object).every(key => keys.includes(key));
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f\x7f]/.test(value);
const vector = (v, length) => Array.isArray(v) && v.length === length &&
  v.every(n => Number.isFinite(n) && Math.abs(n) < 1e9);

// Match readPose and readSheetView. No URLs, drafts, cursors or invitation data
// belong to a camera sample on an automatically connected socket.
function validCamera(camera, revision) {
  if (!only(camera,['revision','scope','plan','pose','sheetView']) || camera.revision !== revision ||
      typeof camera.plan !== 'boolean' || !label(camera.scope) ||
      !/^(?:house|(?:level|room)\/[^/]+|wall\/[^/]+\/[^/]+)$/.test(camera.scope)) return false;
  const {pose,sheetView} = camera;
  if (!only(pose,['position','target','zoom']) || !vector(pose.position,3) || !vector(pose.target,3) ||
      !Number.isFinite(pose.zoom) || pose.zoom <= 0 || pose.zoom > 1000) return false;
  if (sheetView == null) return true;
  return only(sheetView,['scope','mode','boxes']) && sheetView.scope === camera.scope &&
    sheetView.mode === (camera.plan ? 'plan' : 'wall') && Array.isArray(sheetView.boxes) &&
    sheetView.boxes.every(entry => only(entry,['id','box']) && label(entry.id) && vector(entry.box,4) &&
      entry.box[2] > 0 && entry.box[3] > 0);
}

// One ephemeral hub per project. The Worker supplies the authenticated identity
// and revision on upgrade. A socket cannot change them with a client message.
export function createProjectPresence({maxSessions=64, lifetimeMs=15*60_000}={}) {
  const sessions = new Map();

  function send(peer, message) {
    if (!sessions.has(peer.id)) return;
    try {
      if ((peer.socket.bufferedAmount ?? 0) < 256*1024) {
        peer.socket.send(JSON.stringify(message));
        return;
      }
    } catch { /* The socket closed before its close event arrived. */ }
    queueMicrotask(() => disconnect(peer,4002));
  }
  const identity = peer => ({peerId:peer.id, name:peer.name, ...(peer.icon && {icon:peer.icon})});
  const describe = (peer,viewer) => ({...identity(peer), disabled:peer.revision !== viewer.revision});

  // Advertise one tab per person, preferring a matching revision. Keeping the
  // first match stable avoids interrupting a follow when another tab opens.
  function refresh(viewer, initial=false, updatedAccount) {
    const visible = new Map();
    for (const peer of sessions.values()) {
      if (peer.account === viewer.account) continue;
      const current = visible.get(peer.account);
      if (!current || (current.revision !== viewer.revision && peer.revision === viewer.revision))
        visible.set(peer.account,peer);
    }
    const previous = viewer.visible;
    viewer.visible = visible;
    if (initial) {
      send(viewer,{type:'joined',...identity(viewer),
        peers:Array.from(visible.values(), peer => describe(peer,viewer))});
      return;
    }
    for (const [account,peer] of previous) {
      if (visible.get(account) !== peer) send(viewer,{type:'peer-left',peerId:peer.id});
    }
    for (const [account,peer] of visible) {
      if (previous.get(account) !== peer || account === updatedAccount)
        send(viewer,{type:'peer-joined',peer:describe(peer,viewer)});
    }
  }

  function stop(viewer) {
    if (!viewer.follow) return;
    const {leader,request} = viewer.follow;
    viewer.follow = null;
    // Even a tab hidden behind its account's bubble can be a follower.
    send(leader,{type:'relay',from:viewer.id,data:{type:'camera-stop',request}});
  }
  function disconnect(viewer,code) {
    if (!sessions.delete(viewer.id)) return;
    clearTimeout(viewer.timer);
    stop(viewer);
    for (const other of sessions.values()) {
      if (other.follow?.leader === viewer) other.follow = null;
      refresh(other);
    }
    if (code) {
      try { viewer.socket.close(code); } catch { /* Already closed. */ }
    }
  }

  function receive(from,raw) {
    if (!sessions.has(from.id) || typeof raw !== 'string' || raw.length > 16384) return;
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message?.type !== 'relay') return;
    const to = sessions.get(message.to);
    if (!to || to.account === from.account || to.revision !== from.revision) return;
    const {type,request,camera} = message.data ?? {};
    if (!Number.isSafeInteger(request) || request < 1) return;
    if (type === 'camera-follow' && from.visible.get(to.account) === to) {
      stop(from);
      from.follow = {leader:to,request};
      send(to,{type:'relay',from:from.id,data:{type,request}});
    } else if (type === 'camera-stop' && from.follow?.leader === to && from.follow.request === request) {
      stop(from);
    } else if (type === 'camera' && to.follow?.leader === from && to.follow.request === request) {
      if (camera === null) to.follow = null;
      else if (!validCamera(camera,from.revision)) return;
      send(to,{type:'relay',from:from.id,data:{type,request,camera}});
    }
  }

  function attach(socket,{account,name,icon,revision}) {
    if (!label(account) || !label(revision)) return socket.close(4003);
    if (sessions.size >= maxSessions) return socket.close(4004);
    // Anonymous labels last only while an account has tabs in this project.
    const active = [...sessions.values()];
    const sameAccount = active.find(peer => peer.account === account);
    const selectedIcon = icon === '' || isAccountIcon(icon) ? icon : sameAccount?.icon;
    const iconChanged = sameAccount && sameAccount.icon !== selectedIcon;
    // A fresh authenticated tab can carry an icon saved while another tab
    // represented this account. Retain that tab's camera and update its badge.
    if (iconChanged) for (const peer of active) if (peer.account === account) peer.icon = selectedIcon;
    let number = sameAccount?.number ?? 1;
    if (!sameAccount) {
      const used = new Set(active.map(peer => peer.number));
      while (used.has(number)) number++;
    }
    const viewer = {socket,id:crypto.randomUUID(),account,revision,number,icon:selectedIcon,
      name:(label(name) && name.trim().slice(0,REVIEW_NAME_MAX_LENGTH)) || 'Member '+number};
    sessions.set(viewer.id,viewer);
    socket.addEventListener('message', event => receive(viewer,event.data));
    socket.addEventListener('close', () => disconnect(viewer), {once:true});
    socket.addEventListener('error', () => disconnect(viewer,4002), {once:true});
    // Reconnect through the authenticated upgrade to recheck membership.
    viewer.timer = setTimeout(() => disconnect(viewer,4001),lifetimeMs);
    viewer.timer.unref?.();
    refresh(viewer,true);
    for (const other of sessions.values()) {
      if (other === viewer) continue;
      if (iconChanged && other.account === account) send(other,{type:'profile-updated',...identity(other)});
      refresh(other,false,iconChanged ? account : undefined);
    }
  }
  return {attach};
}

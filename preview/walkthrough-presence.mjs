import {createPresencePeer} from './board-presence.mjs';

const vector = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const validPose = pose => pose && vector(pose.position) && vector(pose.target) &&
  (pose.zoom === undefined || Number.isFinite(pose.zoom) && pose.zoom > 0);
const sample = value => value && (value.pose === null || validPose(value.pose)) &&
  (value.point === null || vector(value.point));
const sameVector = (a,b) => a === b || a && b && a.every((v,i)=>v===b[i]);
const samePose = (a,b) => a === b || a && b && sameVector(a.position,b.position) &&
  sameVector(a.target,b.target) && a.zoom === b.zoom;

// The stage supplies immutable camera coordinates, world-space hit testing and
// viewport CSS projection. The room, branch and authenticated editor come from
// the live session. No draft or project mutation is involved.
export function attachWalkthroughPresence({element,controlsElement,stage,getSession,getScope,
  getName = ()=>'Editor',iceServers = []}) {
  const doc = element.ownerDocument;
  const status = doc.createElement('span'), follow = doc.createElement('button'), marker = doc.createElement('span');
  follow.type = 'button'; follow.textContent = 'Follow camera'; follow.setAttribute('aria-pressed','false');
  follow.disabled = true; controlsElement.append(status,follow);
  Object.assign(marker.style,{position:'fixed',pointerEvents:'none',zIndex:'1000',borderLeft:'3px solid var(--terracotta, #B34420)',
    background:'var(--espresso, #231F1B)',color:'var(--parchment, #F3EDE1)',padding:'2px 5px'});
  doc.body.append(marker); marker.hidden = true;
  let session,room,name,peer,available=false,following=false,remote=null,applied=null;
  let position=null,localPose=null,localPoint=null,sentAt=-Infinity,timer,disposed=false;

  function render() {
    const xy = room && remote?.point && stage.project(remote.point);
    const rect = element.getBoundingClientRect();
    marker.hidden = !xy || !Number.isFinite(xy.x) || !Number.isFinite(xy.y) ||
      xy.x<rect.left || xy.x>rect.right || xy.y<rect.top || xy.y>rect.bottom;
    if (!marker.hidden) {
      marker.textContent = remote.name;
      marker.style.left = Math.round(xy.x)+'px'; marker.style.top = Math.round(xy.y)+'px';
    }
  }
  function updateControls() {
    follow.disabled = !available || !remote?.pose && !following;
    follow.setAttribute('aria-pressed',String(following));
    follow.textContent = following ? 'Stop following' : 'Follow camera';
    status.textContent = !room ? '' : available ? (remote?.name ?? 'Editor')+' connected' : 'Live walkthrough unavailable';
  }
  function send(reliable = false) {
    clearTimeout(timer); timer=undefined;
    if (!peer || !room || disposed) return;
    const delay = 50 - (performance.now()-sentAt);
    if (!reliable && delay > 0) { timer = setTimeout(send,delay); return; }
    sentAt = performance.now();
    peer.publish({pose:following ? null : localPose,point:localPoint},reliable);
  }
  function frame() {
    if (!room || disposed) return;
    const next = stage.readPose();
    const changed = !samePose(next,localPose);
    if (changed) {
      localPose = validPose(next) ? next : null;
      if (position) localPoint = stage.raycast(...position);
      if (!following || position) send(false);
    }
    if (remote?.point) render();
  }
  function followCamera(value) {
    following = Boolean(value && remote?.pose && available);
    if (following) { applied = remote.pose; stage.applyPose(applied); }
    else { applied = null; localPose=stage.readPose(); }
    updateControls(); send(true);
  }
  function receive(value) {
    const old = remote;
    remote = value;
    if (following && value?.pose && !samePose(applied,value.pose)) { applied=value.pose; stage.applyPose(applied); }
    if (following && !value) followCamera(false);
    if (old?.name !== value?.name || Boolean(old?.pose) !== Boolean(value?.pose)) updateControls();
    render();
  }
  function refresh() {
    if (disposed) return;
    const nextSession = getSession();
    const nextRoom = !doc.hidden && nextSession ? getScope()?.roomId ?? null : null;
    if (session !== nextSession) {
      peer?.dispose(); session=nextSession;
      peer=session?.walkthroughPresence ? createPresencePeer({presence:session.walkthroughPresence,
        topic:'walkthrough',iceServers,acceptSample:sample,onSample:receive,
        onAvailability:ok=>{ available=ok; if (!ok) following=false; updateControls(); }}) : null;
      room = undefined;
    }
    const nextName = getName();
    const changed = room !== nextRoom || name !== nextName;
    if (changed) { room=nextRoom; name=nextName; remote=localPoint=position=applied=null; following=false; localPose=null; clearTimeout(timer); }
    peer?.scope(room,name);
    if (changed) { frame(); render(); updateControls(); }
  }
  function move(event) {
    if (!room) return;
    position = [event.clientX,event.clientY];
    localPoint = stage.raycast(...position);
    send();
  }
  function leave() { position=localPoint=null; send(true); }
  function gesture() { if (following) followCamera(false); }
  function toggle() { followCamera(!following); }
  follow.addEventListener('click',toggle);
  element.addEventListener('pointermove',move); element.addEventListener('pointerleave',leave);
  element.addEventListener('pointerdown',gesture); element.addEventListener('wheel',gesture,{passive:true});
  doc.addEventListener('visibilitychange',refresh);
  const unframe = stage.onFrame(frame);
  refresh();
  return {refresh,dispose() {
    disposed=true; clearTimeout(timer); unframe(); peer?.dispose();
    doc.removeEventListener('visibilitychange',refresh); follow.removeEventListener('click',toggle);
    element.removeEventListener('pointermove',move); element.removeEventListener('pointerleave',leave);
    element.removeEventListener('pointerdown',gesture); element.removeEventListener('wheel',gesture);
    status.remove(); follow.remove(); marker.remove();
  }};
}

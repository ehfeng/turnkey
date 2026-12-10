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
  Object.assign(marker.style,{position:'fixed',pointerEvents:'none',zIndex:'1000',borderLeft:'3px solid #4499ac',
    background:'#182c39',color:'white',padding:'2px 5px'});
  doc.body.append(marker); marker.hidden = true;
  let session,room,name,peer,available=false,following=false,remote=null,applied=null;
  let position=null,localPose=null,sentAt=-Infinity,timer,disposed=false;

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
    if (!available || !peer || !room || disposed) return;
    const delay = 50 - (performance.now()-sentAt);
    if (!reliable && delay > 0) {
      timer ??= setTimeout(() => { timer=undefined; send(); },delay);
      return;
    }
    clearTimeout(timer); timer=undefined;
    sentAt = performance.now();
    // Sample with the current camera after coalescing pointer and camera motion.
    const point = position ? stage.raycast(...position) : null;
    peer.publish({pose:following ? null : localPose,point},reliable);
  }
  function readPose() {
    const pose = stage.readPose();
    return validPose(pose) ? pose : null;
  }
  function frame() {
    if (!available || !room || disposed) return;
    const next = readPose();
    if (!samePose(next,localPose)) {
      localPose = next;
      if (!following || position) send(false);
    }
    if (remote?.point) render();
  }
  function followCamera(value) {
    following = Boolean(value && remote?.pose && available);
    if (following) { applied = remote.pose; stage.applyPose(applied); }
    else { applied = null; localPose=readPose(); }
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
        onAvailability:ok=>{
          if (available === ok) return;
          available=ok;
          if (ok) { localPose=readPose(); send(true); }
          else following=false;
          updateControls();
        }}) : null;
      room = undefined;
    }
    const nextName = getName();
    const changed = room !== nextRoom || name !== nextName;
    if (changed) { room=nextRoom; name=nextName; remote=position=applied=null; following=false; localPose=null; clearTimeout(timer); timer=undefined; }
    peer?.scope(room,name);
    if (changed) { frame(); render(); updateControls(); }
  }
  function move(event) {
    if (!room) return;
    position = [event.clientX,event.clientY];
    send();
  }
  function leave() { position=null; send(true); }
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

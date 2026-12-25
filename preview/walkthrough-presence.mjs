import {createPresencePeer} from './board-presence.mjs';
import {mountCameraPresence} from './camera-presence.mjs';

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
export function attachWalkthroughPresence({element,controlsElement,peerHost,stage,getSession,getScope,
  getName = ()=>'Editor',iceServers = []}) {
  const doc = element.ownerDocument;
  const status = doc.createElement('span'), marker = doc.createElement('span');
  controlsElement.append(status);
  const presence = mountCameraPresence({viewport:element,peerHost,onFollow:followCamera});
  Object.assign(marker.style,{position:'fixed',pointerEvents:'none',zIndex:'1000',
    color:'white',borderRadius:'0 5px 5px',padding:'2px 5px'});
  doc.body.append(marker); marker.hidden = true;
  let session,room,name,peer,available=false,following=false,remote=null,applied=null;
  let peerId,remoteId,applying=false;
  let position=null,localPose=null,localPoint=null,pointStale=false,sentAt=-Infinity,timer,disposed=false;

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
    if (disposed) return;
    const connected = available && remote && remoteId;
    presence.update({peerId:room && peerId,name,
      peers:connected ? [{id:remoteId,name:remote.name,disabled:!remote.pose}] : [],
      following:following ? remoteId : null});
    if (connected) marker.style.background = presence.color(remoteId);
    status.textContent = !room ? '' : connected ? remote.name+' connected' :
      peerId && !remoteId ? 'Waiting for another camera' : 'Live walkthrough unavailable';
  }
  function send(reliable = false) {
    clearTimeout(timer); timer=undefined;
    if (!peer || !room || disposed) return;
    const delay = 50 - (performance.now()-sentAt);
    if (!reliable && delay > 0) { timer = setTimeout(send,delay); return; }
    sentAt = performance.now();
    // Hit-test the house once per published sample, not once per pointer event.
    if (pointStale) { localPoint = stage.raycast(...position); pointStale = false; }
    peer.publish({pose:following ? null : localPose,point:localPoint},reliable);
  }
  function frame() {
    if (!room || disposed) return;
    const next = stage.readPose();
    const changed = !samePose(next,localPose);
    if (changed) {
      // A local change (including keyboard movement or Fit view) takes over.
      localPose = validPose(next) ? next : null;
      pointStale = Boolean(position);
      if (following && !applying) followCamera(null);
      else if (!following || position) send(false);
    }
    if (remote?.point) render();
  }
  function applyCamera(pose) {
    applied = pose;
    applying = true;
    try { stage.applyPose(pose); localPose=stage.readPose(); }
    finally { applying = false; }
  }
  function followCamera(id) {
    following = Boolean(id && id === remoteId && remote?.pose && available);
    if (following) applyCamera(remote.pose);
    else { applied = null; localPose=stage.readPose(); }
    updateControls(); send(true);
  }
  function receive(value) {
    const old = remote;
    remote = value;
    if (following && value?.pose && !samePose(applied,value.pose)) applyCamera(value.pose);
    if (following && !value?.pose) followCamera(null);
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
        onAvailability:(ok,self,other)=>{
          available=ok; peerId=self; remoteId=other;
          if (!ok) following=false;
          updateControls();
        }}) : null;
      room = undefined;
    }
    const nextName = getName();
    const changed = room !== nextRoom || name !== nextName;
    if (changed) { room=nextRoom; name=nextName; remote=localPoint=position=applied=null; pointStale=following=false; localPose=null; clearTimeout(timer); }
    peer?.scope(room,name);
    if (changed) { frame(); render(); updateControls(); }
  }
  function move(event) {
    if (!room) return;
    if (event.target.closest('.tk-presence')) {
      if (position) leave();
      return;
    }
    position = [event.clientX,event.clientY];
    pointStale = true;
    send();
  }
  function leave() { position=localPoint=null; pointStale=false; send(true); }
  function gesture(event) {
    if (following && !event.target.closest('.tk-presence')) followCamera(null);
  }
  element.addEventListener('pointermove',move); element.addEventListener('pointerleave',leave);
  element.addEventListener('pointerdown',gesture); element.addEventListener('wheel',gesture,{passive:true});
  doc.addEventListener('visibilitychange',refresh);
  const unframe = stage.onFrame(frame);
  refresh();
  return {refresh,dispose() {
    disposed=true; clearTimeout(timer); unframe(); peer?.dispose();
    doc.removeEventListener('visibilitychange',refresh);
    element.removeEventListener('pointermove',move); element.removeEventListener('pointerleave',leave);
    element.removeEventListener('pointerdown',gesture); element.removeEventListener('wheel',gesture);
    status.remove(); presence.dispose(); marker.remove();
  }};
}

import {createProjectStage} from './project-stage.mjs';
import {mountReviewNavigation} from './review-navigation.mjs';

const notice = document.getElementById('status');
function roomCamera(host, stage, roomId, params) {
  const angle = Number(params.get('orbitDeg'));
  if (angle && Math.abs(angle) <= 360) stage.orbit(angle);
  if (params.get('still') === '1') return;
  const group = document.createElement('div');
  group.className = 'room-camera';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', 'Room camera');
  function button(label, action) {
    const control = document.createElement('button');
    control.type = 'button';
    control.textContent = label;
    control.onclick = action;
    group.append(control);
  }
  button('Rotate left', () => stage.orbit(-45));
  button('Opposite side', () => stage.orbit(180));
  button('Rotate right', () => stage.orbit(45));
  button('Fit view', () => stage.fit(roomId));
  host.append(group);
}

async function openPreview() {
try {
  const params = new URLSearchParams(location.search);
  const state = await (await fetch('./scene.json')).json();
  const issues = state.draftPlacementDiagnostics ?? [];
  const host = document.querySelector('main'), revisionId = params.get('revision');
  const still = params.get('still') === '1' && !revisionId && !params.has('compareCamera');
  const stage = createProjectStage(host,{still,assetBase:'./blobs/',authored:true,
    draftPreview:issues.length > 0,floorNavigation:params.get('floorNavigation') !== 'off'});
  const [kind, id] = (params.get('scope')??'house').split('/');
  const roomId = kind === 'room' || kind === 'wall' ? id : null;
  if (roomId && !state.model.rooms.some(row => row.id === roomId)) throw Error('This room is unavailable in this revision.');
  if (revisionId && !params.has('compareCamera')) {
    const navigation = mountReviewNavigation({host,stage,state,params,revisionId,onChange(next) {
      try {
        const url=new URL(location.href);url.search=next.toString();
        if(url.href!==location.href)history.pushState(null,'',url);
      } catch { /* An opaque sandbox can still review and copy the model in place. */ }
    }});
    await navigation.ready;
    window.addEventListener('popstate',()=>navigation.navigate(new URLSearchParams(location.search),{emit:false}));
    window.addEventListener('pagehide',()=>{navigation.dispose();stage.dispose();},{once:true});
  } else {
    await stage.update(state,roomId);
    if (!stage.status().complete) throw Error('The retained preview has unavailable geometry.');
    stage.fit(roomId);
    if (roomId && !params.has('compareCamera')) roomCamera(host, stage, roomId, params);
    if (still) stage.finishStill();
  }
  notice.hidden = true;
  if (issues.length) {
    const details = document.createElement('details'), summary = document.createElement('summary');
    summary.textContent = issues.length === 1 ? '1 placement issue' : issues.length + ' placement issues';
    const list = document.createElement('ul');
    for (const issue of issues) {
      const item = document.createElement('li');
      item.textContent = [issue.entities?.[0]?.id,issue.message].filter(Boolean).join(' · ');
      list.append(item);
    }
    details.className = 'placement-issues';
    details.append(summary,list);
    document.body.append(details);
  }
  if (parent !== window && params.get('compareCamera') === '1') {
    let applying = false;
    const send = ready => parent.postMessage({type:'turnkey.compare.camera',pose:stage.readPose(),ready},'*');
    window.addEventListener('message',event => {
      if (event.source !== parent) return;
      if (event.data?.type === 'turnkey.preview.cancelPick') { stage.cancelPick(); return; }
      if (event.data?.type === 'turnkey.preview.pick' && typeof event.data.id==='string') {
        const id=event.data.id;
        stage.pickSurface().then(hit=>parent.postMessage({type:'turnkey.preview.point',id,hit},'*'),
          error=>parent.postMessage({type:'turnkey.preview.point',id,error:error.message},'*'));
        return;
      }
      if (event.data?.type === 'turnkey.preview.fit') { stage.fit(roomId); return; }
      if (event.data?.type === 'turnkey.preview.capture' && typeof event.data.id === 'string') {
        parent.postMessage({type:'turnkey.preview.image',id:event.data.id,image:stage.capture()},'*');
        return;
      }
      if (event.data?.type !== 'turnkey.compare.setCamera') return;
      applying = true;
      try { stage.applyPose(event.data.pose); } finally { applying = false; }
    });
    stage.onFrame(() => { if (!applying) send(false); });
    send(true);
  }
} catch(error) { notice.textContent = 'Preview unavailable. ' + error.message; }
}
void openPreview();

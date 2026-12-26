import {createProjectStage} from './project-stage.mjs';
import {mountReviewNavigation} from './review-navigation.mjs';
import {clearWalkthroughFragment,readWalkthroughPose} from './walkthrough-link.mjs';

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
  const scene=await fetch('./scene.json');
  const state=await scene.json();
  const issues = state.draftPlacementDiagnostics ?? [];
  const host = document.querySelector('main'), revisionId = params.get('revision');
  const still = params.get('still') === '1' && !revisionId && !params.has('compareCamera');
  // Isolated authoring routes contain a short-lived access grant in the path.
  const signed = /^\/(?:[\w-]+|[a-f\d]{64}\/\d+)\/[a-f\d]{64}\/index\.html$/i.test(location.pathname);
  const published = /^\/api\/public\/[^/]+\/preview\/[a-f\d]{64}\/index\.html$/i.test(location.pathname);
  const mayShareWalkthrough = !still && !signed && (published || window.origin !== 'null');
  const walkthroughAddress = mayShareWalkthrough ? (url, levelId) => {
    url.searchParams.set('scope', 'level/'+levelId);
    for (const key of ['view','room','floor']) url.searchParams.delete(key);
  } : undefined;
  // Keep the short-lived grant out of the geometry cache key. Sandboxed
  // frames and older hosts retain the original relative blob route.
  const scope=scene.headers.get('X-Turnkey-Geometry');
  const cachedGeometry=signed && window.origin===location.origin && /^[a-f0-9]{64}$/.test(scope);
  const stage = createProjectStage(host,{still,assetBase:'./blobs/',authored:true,
    ...(cachedGeometry ? {
      assetUrl:hash=>'/geometry/'+scope+'/'+hash,
      fetchAsset:url=>fetch(url,{mode:'same-origin',redirect:'error',headers:{'X-Turnkey-Preview':location.pathname}})
    } : {}),
    draftPreview:issues.length > 0,floorNavigation:params.get('floorNavigation') !== 'off',walkthroughAddress});
  const [kind, id] = (params.get('scope')??'house').split('/');
  const roomId = kind === 'room' || kind === 'wall' ? id : null;
  if (roomId && !state.model.rooms.some(row => row.id === roomId)) throw Error('This room is unavailable in this revision.');
  if (revisionId && !params.has('compareCamera')) {
    const navigation = mountReviewNavigation({host,stage,state,params,revisionId,walkthroughPose:readWalkthroughPose(location.hash),onChange(next) {
      try {
        const url=clearWalkthroughFragment(new URL(location.href));url.search=next.toString();
        if(url.href!==location.href)history.pushState(null,'',url);
      } catch { /* An opaque sandbox can still review and copy the model in place. */ }
    }});
    await navigation.ready;
    window.addEventListener('popstate',()=>navigation.navigate(new URLSearchParams(location.search),
      {emit:false,walkthroughPose:readWalkthroughPose(location.hash)}));
    window.addEventListener('pagehide',()=>{navigation.dispose();stage.dispose();},{once:true});
  } else {
    await stage.update(state,roomId);
    if (!stage.status().complete) throw Error('The retained preview has unavailable geometry.');
    stage.fit(roomId);
    if (!still) {
      function replayWalkthrough() {
        const pose = readWalkthroughPose(location.hash);
        const scope = new URLSearchParams(location.search).get('scope');
        const levelId = /^level\/([^/]+)$/.exec(scope ?? '')?.[1];
        if (stage.isWalking) stage.endReviewWalk();
        if (pose && levelId) stage.restoreWalkthrough(levelId, pose);
      }
      replayWalkthrough();
      window.addEventListener('popstate', replayWalkthrough);
      host.addEventListener('turnkey:walk-exit', () => {
        const url = clearWalkthroughFragment(new URL(location.href));
        // A sandbox can load a published shared view without changing its URL.
        try { if (url.href !== location.href) history.replaceState(history.state, '', url); } catch {}
      });
    }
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

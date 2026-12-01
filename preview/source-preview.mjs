import {createProjectStage} from './project-stage.mjs';

const notice = document.getElementById('status');
async function openPreview() {
try {
  const params = new URLSearchParams(location.search);
  const room = (params.get('scope') ?? '').replace(/^room\//,'');
  const state = await (await fetch('./scene.json')).json();
  const stage = createProjectStage(document.querySelector('main'),{assetBase:'./blobs/'});
  const roomId = room && room !== 'house' ? room : null;
  if (roomId && !state.model.rooms.some(row => row.id === roomId)) throw Error('This room is unavailable in this revision.');
  await stage.update(state,roomId);
  if (!stage.status().complete) throw Error('The retained preview has unavailable geometry.');
  stage.fit(roomId);
  notice.hidden = true;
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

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
      if (event.source !== parent || event.data?.type !== 'turnkey.compare.setCamera') return;
      applying = true;
      try { stage.applyPose(event.data.pose); } finally { applying = false; }
    });
    stage.onFrame(() => { if (!applying) send(false); });
    send(true);
  }
} catch(error) { notice.textContent = 'Preview unavailable. ' + error.message; }
}
void openPreview();

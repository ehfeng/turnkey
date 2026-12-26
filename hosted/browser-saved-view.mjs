import {normalizeSavedView} from '../shared/saved-view.mjs';
import {mountShareDialog} from './browser-share.mjs';

export function sharedCamera(revisionId) {
  const fragment = new URLSearchParams(location.hash.slice(1));
  if (!fragment.has('saved')) return;
  try {
    const saved = normalizeSavedView(JSON.parse(fragment.get('saved')));
    if (saved?.revisionId === revisionId && saved.scope === new URLSearchParams(location.search).get('scope')) return saved;
  } catch { /* A malformed fragment falls back to the ordinary camera. */ }
}

// Public links expose pixels only. Never include the surrounding menus, people,
// notes, hidden rooms or credentials in the published view.
async function paintSheet(ctx, element, rect) {
  const bounds = element.getBoundingClientRect();
  const copy = element.cloneNode(true);
  copy.setAttribute('width',bounds.width);
  copy.setAttribute('height',bounds.height);
  const image = new Image();
  image.src = 'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(new XMLSerializer().serializeToString(copy));
  await image.decode();
  ctx.drawImage(image,bounds.x-rect.x,bounds.y-rect.y,bounds.width,bounds.height);
}

async function captureImage(host) {
  const source = host.dataset.reviewView === '3d' ? host.querySelector(':scope > canvas') : null;
  const sheets = [...host.querySelectorAll('.tk-review-sheets svg[role="img"]')];
  if (!source && !sheets.length) throw Error('Open a plan or 3D view to publish an image.');
  const bounds = (source || host).getBoundingClientRect();
  const image = document.createElement('canvas');
  image.width=1200;
  image.height=630;
  const ctx = image.getContext('2d');
  ctx.fillStyle = '#f8f6f1';
  ctx.fillRect(0,0,image.width,image.height);
  const scale = Math.min(image.width/bounds.width,image.height/bounds.height);
  ctx.translate((image.width-bounds.width*scale)/2,(image.height-bounds.height*scale)/2);
  ctx.scale(scale,scale);
  if (source) ctx.drawImage(source,0,0,bounds.width,bounds.height);
  else for (const sheet of sheets) await paintSheet(ctx,sheet,bounds);
  return image.toDataURL('image/jpeg',.88);
}

export function connectSharing({app:{stage,navigation},host,projectId,revisionId,saved}) {
  const params = navigation.getParams();
  if (saved && params.get('scope')===saved.scope) {
    if (saved.pose && host.dataset.reviewView==='3d') stage?.applyPose(saved.pose);
    if (saved.sheet) navigation.applySheetView(saved.sheet);
  }
  const url = new URL(location.href);
  const requestId = url.searchParams.get('request');
  if (saved || requestId) {
    if (saved) url.hash = '';
    url.searchParams.delete('request');
    history.replaceState(history.state,'',url);
  }
  function readView() {
    if (host.dataset.reviewView === 'still')
      throw Error('This preview cannot save its camera. Switch to Plan to share a view on this device.');
    const walking = stage?.isWalking;
    const scope = walking ? 'level/'+stage.walkingLevelId : navigation.getParams().get('scope');
    const model = host.dataset.reviewView==='3d';
    const view = normalizeSavedView({revisionId,scope,view:model?'3d':'plan',
      ...(model ? {pose:stage.readPose(),walkthrough:walking} : {sheet:navigation.readSheetView()})});
    if (!view) throw Error('Wait for the saved view to finish loading.');
    return view;
  }
  mountShareDialog({trigger:document.querySelector('#share-view'),projectId,requestId,readView,
    capture:() => captureImage(host)});
}

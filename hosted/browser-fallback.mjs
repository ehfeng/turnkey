import {unpackGeometryBuffers} from '../shared/geometry-buffers.mjs';
import {mountReviewNavigation} from '../preview/review-navigation.mjs';

function button(label, action) {
  const control = document.createElement('button');
  control.type = 'button';
  control.textContent = label;
  control.onclick = action;
  return control;
}

function select(label, choices, selected, change) {
  const control = document.createElement('select');
  control.setAttribute('aria-label', label);
  for (const [value, title] of choices) control.add(new Option(title, value));
  control.value = selected;
  control.onchange = () => change(Number(control.value));
  return control;
}

// Keep the last camera for each scope while switching between plans and stills.
function stillViewer(url) {
  const cameras = new Map();
  return ({scope, name, sheets, dock}) => {
    const camera = cameras.get(scope) ?? {angle:0, zoom:1, width:640};
    cameras.set(scope, camera);
    const frame = document.createElement('div');
    frame.className = 'review-still';
    const status = document.createElement('output');
    status.setAttribute('aria-live','polite');
    sheets.append(frame);
    let pending, objectUrl;
    function clear() {
      pending?.abort();
      frame.replaceChildren();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = undefined;
    }
    async function render() {
      clear();
      const request = pending = new AbortController();
      const {angle, zoom, width} = camera;
      const label = name+' · '+angle+'° · '+zoom+'×';
      status.textContent = 'Rendering '+label+'…';
      frame.append(status);
      try {
        const response = await fetch(url, {
          method:'POST', mode:'same-origin', redirect:'error', headers:{'Content-Type':'application/json'},
          signal:AbortSignal.any([request.signal, AbortSignal.timeout(60000)]),
          body:JSON.stringify({scope, angle, zoom, width}),
        });
        if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== 'image/jpeg')
          throw Error('Missing image');
        const blob = await response.blob();
        if (request.signal.aborted) return;
        const image = new Image();
        image.alt = '3D preview of '+label;
        image.src = objectUrl = URL.createObjectURL(blob);
        await image.decode();
        if (!request.signal.aborted) frame.replaceChildren(image);
      } catch {
        if (request.signal.aborted) return;
        status.textContent = 'Preview unavailable. You can still use the plan.';
        frame.append(button('Retry preview', render));
      }
    }
    function rotate(delta) {
      camera.angle = (camera.angle + delta + 360) % 360;
      render();
    }
    dock.append(
      button('Rotate left', () => rotate(-45)),
      button('Rotate right', () => rotate(45)),
      select('Zoom', [[1,'1×'],[1.5,'1.5×'],[2,'2×']], camera.zoom, value => { camera.zoom = value; render(); }),
      select('Image width', [[640,'640 px'],[1280,'1280 px']], camera.width, value => { camera.width = value; render(); }),
    );
    render();
    return clear;
  };
}

export function mountFallbackReview({host, navigationMenu, state, revisionId, onLocation, assetBase, assetUrl, fetchAsset=fetch}, renderUrl) {
  const params = new URLSearchParams(location.search);
  if (!params.has('scope') && params.get('room')) params.set('scope','room/'+params.get('room'));
  host.classList.add('review-fallback');
  const tip = document.createElement('p');
  tip.className = 'review-fallback-tip';
  tip.textContent = renderUrl
    ? 'Interactive 3D needs WebGL. Rotate the preview or measure on the plan.'
    : 'Interactive 3D needs WebGL. Explore and measure rooms on the plan.';
  host.append(tip);
  const navigation = mountReviewNavigation({
    host, navigationMenu, state, revisionId, params, onChange:onLocation, showStill:renderUrl && stillViewer(renderUrl),
    // Read static geometry only. The fallback needs neither textures nor WebGL.
    async loadPlanAsset(hash) {
      const response = await fetchAsset(assetUrl?.(hash) ?? assetBase+hash, {credentials:'same-origin'});
      if (!response.ok) return;
      const {object,geometries} = unpackGeometryBuffers(await response.json());
      if (object && Array.isArray(geometries)) return {root:object,resources:new Map(geometries.map(g=>[g.uuid,g]))};
    },
  });
  return {navigation, restore:next => navigation.navigate(next,{emit:false})};
}

// Browser Run and the sandboxed comparison card share this self-contained
// renderer. The bundle contains no project state or executable project builders.
import {createProjectStage} from './project-stage.mjs';
import {mountComparisonStage, renderComparisonStills} from './comparison-stage.mjs';

window.turnkeyMountComparisonStage = mountComparisonStage;
window.turnkeyRenderComparisonStills = renderComparisonStills;

const geometry = new Map();
let stage, basePose;
let parts = [];

window.turnkeyRender = async ({chunks, view, state}) => {
  for (const {hash, bytes, last} of chunks) {
    parts.push(Uint8Array.fromBase64(bytes));
    if (last) {
      const data = new Blob(parts).stream().pipeThrough(new DecompressionStream('gzip'));
      geometry.set(hash, URL.createObjectURL(await new Response(data).blob()));
      parts = [];
    }
  }
  if (!view) return 'loaded';
  if (state) {
    const [kind, id] = view.scope.split('/');
    const room = kind === 'room' ? id : null;
    stage = createProjectStage(document.body, {authored:true, floorNavigation:true,
      assetUrl(hash) {
        if (!geometry.has(hash)) throw Error('Missing geometry.');
        return geometry.get(hash);
      },
    });
    await stage.update(state, room);
    if (!stage.status().complete) throw Error('Incomplete scene.');
    stage.fit(room);
    if (kind === 'level') stage.setReviewLevel(id);
    basePose = stage.readPose();
    for (const url of geometry.values()) URL.revokeObjectURL(url);
    geometry.clear();
  }
  const {position:[x,y,z], target} = basePose;
  const [a,,b] = target;
  const radians = view.angle * Math.PI / 180, c = Math.cos(radians), s = Math.sin(radians);
  stage.applyPose({target, zoom:view.zoom, position:[a+(x-a)*c-(z-b)*s, y, b+(x-a)*s+(z-b)*c]});
  const canvas = document.querySelector('canvas');
  if (canvas.width !== view.width || canvas.height !== view.width * 3/4) throw Error('Unexpected viewport.');
  return canvas.toDataURL('image/jpeg',0.82).split(',')[1];
};

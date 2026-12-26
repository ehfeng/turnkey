// A saved view identifies a single immutable revision. Never persist arbitrary
// viewer query strings, collaboration tokens or client-provided redirect URLs.
const component = value => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= 256 && !/[/\\\x00-\x1f\x7f]/.test(value);
const vector = (value, length) => Array.isArray(value) && value.length === length &&
  value.every(n => Number.isFinite(n) && Math.abs(n) <= 1e7);

export function normalizeSavedView(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const {revisionId, scope = 'house', view = '3d', pose, walkthrough = false, sheet} = input;
  if (!component(revisionId) || typeof scope !== 'string' || !['3d','plan'].includes(view)) return null;
  const [kind,...ids] = scope.split('/');
  if (!ids.every(component) || !(scope === 'house' || (['level','room'].includes(kind) && ids.length === 1) ||
    (kind === 'wall' && ids.length === 2 && view === 'plan'))) return null;
  const saved = {revisionId, scope, view};
  if (pose !== undefined) {
    if (view !== '3d' || !vector(pose?.position,3) || !vector(pose.target,3) ||
        Math.hypot(...pose.position.map((n,i) => n - pose.target[i])) <= 1e-6 ||
        !Number.isFinite(pose.zoom) || pose.zoom <= 0 || pose.zoom > 1000) return null;
    saved.pose = {position:pose.position, target:pose.target, zoom:pose.zoom};
  }
  if (typeof walkthrough !== 'boolean' || walkthrough && (!pose || kind !== 'level')) return null;
  if (walkthrough) saved.walkthrough = true;
  if (sheet !== undefined) {
    if (view !== 'plan' || !Array.isArray(sheet?.boxes) || sheet.boxes.length > 32 ||
      !sheet.boxes.every(item => component(item?.id) && vector(item.box,4) && item.box[2] > 0 && item.box[3] > 0)) return null;
    saved.sheet = {scope,mode:kind === 'wall' ? 'wall' : 'plan',boxes:sheet.boxes.map(({id,box}) => ({id,box}))};
  }
  return saved;
}

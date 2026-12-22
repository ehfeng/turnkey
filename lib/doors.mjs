// The two leaves meet on the same plane. Leave room for a small reveal at
// each jamb and at the seam, even when modelling a miniature cabinet.
function layout({ widthMm, heightMm }) {
  const gap = Math.min(3, widthMm / 10, heightMm / 10);
  const width = (widthMm - 3 * gap) / 2000;
  return { width, height: (heightMm - 2 * gap) / 1000, pitch: width + gap / 1000 };
}

const positive = value => Number.isFinite(value) && value > 0;
const validPosition = value => Number.isFinite(value) && Math.abs(value) <= 1;

/**
 * Two coplanar sliding closet doors for a clear opening in millimetres.
 * The origin is the bottom centre of the opening at the closed panel
 * centreline, in metres. X spans the opening, Y is up, and +Z faces out.
 */
export function buildInlineSlidingDoor({ THREE, widthMm, heightMm, thicknessMm = 20, clearanceMm = 8, material }) {
  const data = { widthMm, heightMm, thicknessMm, clearanceMm };
  for (const [key, value] of Object.entries(data)) {
    if (!positive(value)) throw new RangeError(`${key} must be a positive number`);
  }
  const group = new THREE.Group();
  group.name = 'inline-sliding-door';
  group.userData.inlineSlidingDoor = data;
  const { width, height } = layout(data);
  const thickness = thicknessMm / 1000;
  const finish = material ?? new THREE.MeshStandardMaterial({ color: 0xd5dbd2, roughness: 0.65 });
  const graphite = new THREE.MeshStandardMaterial({ color: 0x37342f, roughness: 0.45, metalness: 0.25 });

  // A recessed finger pull keeps the entire assembly within the panel depth.
  // Mirror the same geometry so both pulls sit near the outer jambs.
  const panel = new THREE.Shape();
  panel.moveTo(-width / 2, 0);
  panel.lineTo(-width / 2, height);
  panel.lineTo(width / 2, height);
  panel.lineTo(width / 2, 0);
  panel.closePath();
  const x = width / 2 - Math.min(0.065, width / 4);
  const y = Math.min(1.05, height / 2);
  const radius = Math.min(0.017, width / 10, height / 12);
  const halfLength = Math.min(0.068, height / 6);
  const slot = new THREE.Path();
  slot.absarc(x, y + halfLength, radius, 0, Math.PI);
  slot.absarc(x, y - halfLength, radius, Math.PI, 2 * Math.PI);
  slot.closePath();
  panel.holes.push(slot);
  const face = new THREE.ExtrudeGeometry(panel, { depth: thickness * 0.75, bevelEnabled: false, curveSegments: 6 });
  const back = new THREE.BoxGeometry(width, height, thickness / 4);
  const pull = new THREE.BoxGeometry(2 * radius, 2 * (halfLength + radius), thickness / 8);
  for (const side of [-1, 1]) {
    const leaf = new THREE.Group();
    leaf.name = side === -1 ? 'left-leaf' : 'right-leaf';
    leaf.userData.inlineSlidingLeaf = side;
    leaf.scale.x = side;
    const front = new THREE.Mesh(face, finish);
    front.position.z = -thickness / 4;
    const rear = new THREE.Mesh(back, finish);
    rear.position.set(0, height / 2, -3 * thickness / 8);
    const inset = new THREE.Mesh(pull, graphite);
    inset.name = 'recessed-pull';
    inset.position.set(x, y, -3 * thickness / 16);
    leaf.add(front, rear, inset);
    group.add(leaf);
  }
  return setInlineSlidingDoorPosition(group, 0);
}

function ease(t) {
  return t * t * (3 - 2 * t);
}

/**
 * Seek along a reversible path. -1 opens the left leaf, 0 closes both,
 * +1 opens the right leaf. Passing through 0 seats one before moving the other.
 */
export function setInlineSlidingDoorPosition(group, position) {
  if (!validPosition(position)) throw new RangeError('Door position must be between -1 and 1');
  const data = group.userData.inlineSlidingDoor;
  const { height, pitch } = layout(data);
  const bottomGap = (data.heightMm / 1000 - height) / 2;
  const t = Math.abs(position);
  const out = (data.thicknessMm + data.clearanceMm) / 1000 * ease(Math.min(1, t / 0.25));
  const slide = pitch * ease(Math.max(0, (t - 0.25) / 0.75));
  for (const leaf of group.children) {
    const side = leaf.userData.inlineSlidingLeaf;
    if (side !== -1 && side !== 1) continue;
    const moving = side === Math.sign(position);
    const x = side * (pitch / 2 - (moving ? slide : 0));
    leaf.position.set(x, bottomGap, moving ? out : 0);
  }
  data.position = position;
  // Three.js serializes local matrices, including for previews built before a render.
  group.updateMatrixWorld(true);
  return group;
}

/** Resolve a raycast hit using only metadata preserved by Three.js JSON and clone(). */
export function inlineSlidingDoorHit(object) {
  for (let leaf = object; leaf?.parent; leaf = leaf.parent) {
    const side = leaf.userData.inlineSlidingLeaf;
    if (side !== -1 && side !== 1) continue;
    const data = leaf.parent.userData.inlineSlidingDoor;
    if (!validPosition(data?.position)) continue;
    if (![data.widthMm, data.heightMm, data.thicknessMm, data.clearanceMm].every(positive)) continue;
    return { group: leaf.parent, side };
  }
  return null;
}

/** Serialized hinge on a Y-aligned pivot: 0 is closed, 1 is fully open.
 * angleRad is signed, so the author chooses the actual inward/outward swing.
 * Only bounded numeric metadata is needed after ObjectLoader/clone.
 */
export function validHingedDoor(data) {
  return Boolean(data && Number.isFinite(data.position) && data.position >= 0 && data.position <= 1 &&
    Number.isFinite(data.angleRad) && Math.abs(data.angleRad) > 0 && Math.abs(data.angleRad) <= Math.PI &&
    Number.isFinite(data.closedRotationY) && Math.abs(data.closedRotationY) <= 2 * Math.PI);
}
export function setHingedDoorPosition(pivot, position) {
  const data = pivot.userData.hingedDoor;
  if (!validHingedDoor(data) || !Number.isFinite(position) || position < 0 || position > 1)
    throw new RangeError('Invalid hinged door position or metadata');
  pivot.rotation.y = data.closedRotationY + data.angleRad * position;
  data.position = position;
  pivot.updateMatrix();
  pivot.updateWorldMatrix(true, true);
  return pivot;
}
export function hingedDoorHit(object) {
  for (let pivot = object; pivot; pivot = pivot.parent)
    if (validHingedDoor(pivot.userData.hingedDoor)) return { group: pivot, side: 1, hinged: true };
  return null;
}

// All geometry used for inference is in metres in one horizontal plane.
const PROBE_GAPS = [.025, .15, .3];
const OPEN_DIRECTIONS = [0, -.75, .75, -2, 2, -4, 4];

export function insideFootprint([x, z], polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, zi] = polygon[i], [xj, zj] = polygon[j];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

export function isOutdoorRoom(room) {
  // Older room records may have only a display name for this information.
  const name = room.name?.trim() ?? '';
  return room.outdoor ?? (
    !/\b(?:indoor|enclosed)\b/i.test(name) &&
    /\b(?:balcony|courtyard|deck|patio|porch|terrace)$/i.test(name)
  );
}

function wallFrame(start, end, halfThickness) {
  const dx = end[0] - start[0], dz = end[1] - start[1], length = Math.hypot(dx, dz);
  const tangent = [dx / (length || 1), dz / (length || 1)];
  const normal = [-tangent[1], tangent[0]];
  return { start, end, length, halfThickness, tangent, normal, dx, dz };
}

function probe(frame, center, sign, gap) {
  const offset = sign * (frame.halfThickness + gap);
  return [center[0] + frame.normal[0] * offset, center[1] + frame.normal[1] * offset];
}

function centerAt(frame, t) {
  return [frame.start[0] + frame.dx * t, frame.start[1] + frame.dz * t];
}

function hasFloor(frame, center, sign, contains) {
  return PROBE_GAPS.some(gap => contains(probe(frame, center, sign, gap)));
}

// Legacy builders provide a floor test but may have no plan data for spans.
export function hasFloorOnBothSides(start, end, halfThickness, contains) {
  const frame = wallFrame(start, end, halfThickness);
  if (!frame.length) return false;
  const count = Math.min(256, Math.ceil(frame.length / .25));
  for (let i = 0; i < count; i++) {
    const center = centerAt(frame, (i + .5) / count);
    if (hasFloor(frame, center, 1, contains) && hasFloor(frame, center, -1, contains)) return true;
  }
  return false;
}

function structuralFootprint({ start, end, tangent, normal, halfThickness }) {
  // Extend the ends by half the thickness to cover ordinary butt joints.
  return [[start, -1, -1], [start, -1, 1], [end, 1, 1], [end, 1, -1]]
    .map(([point, along, across]) => point.map((value, axis) =>
      value + halfThickness * (along * tangent[axis] + across * normal[axis])));
}

function rayHitsFootprint(origin, [dx, dz], polygon) {
  if (insideFootprint(origin, polygon)) return true;
  let [x, z] = polygon.at(-1);
  x -= origin[0]; z -= origin[1];
  let previousAcross = x * dz - z * dx, previousAlong = x * dx + z * dz;
  for (const point of polygon) {
    x = point[0] - origin[0]; z = point[1] - origin[1];
    const across = x * dz - z * dx, along = x * dx + z * dz;
    if ((across > 0) !== (previousAcross > 0) &&
        previousAlong - previousAcross * (along - previousAlong) / (across - previousAcross) > 0) return true;
    previousAcross = across; previousAlong = along;
  }
  return false;
}

function openSide(frame, center, sign, boundaries) {
  const origin = probe(frame, center, sign, .01);
  let clear = 0;
  for (const skew of OPEN_DIRECTIONS) {
    const direction = frame.normal.map((n, axis) => sign * n + skew * frame.tangent[axis]);
    if (!boundaries.some(polygon => rayHitsFootprint(origin, direction, polygon)) && ++clear === 2) return true;
  }
  return false;
}

function distanceToWall([x, z], { start, tangent, length }) {
  const dx = x - start[0], dz = z - start[1];
  const along = Math.max(0, Math.min(length, dx * tangent[0] + dz * tangent[1]));
  return Math.hypot(dx - along * tangent[0], dz - along * tangent[1]);
}

function joins(point, frame, neighbor) {
  return distanceToWall(point, neighbor) <= frame.halfThickness + neighbor.halfThickness + .025;
}

function backsOntoBoundary(frame, center, sign, neighbor) {
  const dx = center[0] - neighbor.start[0], dz = center[1] - neighbor.start[1];
  const along = dx * neighbor.tangent[0] + dz * neighbor.tangent[1];
  const offset = -sign * ((dx - along * neighbor.tangent[0]) * frame.normal[0] +
    (dz - along * neighbor.tangent[1]) * frame.normal[1]);
  const nearFace = offset - frame.halfThickness - neighbor.halfThickness;
  return along >= 0 && along <= neighbor.length && nearFace >= -.01 && nearFace <= .15;
}

// exteriorSide is the sign along the plan frame's normal. Omit it when
// neither side is established, so cutaways can still work from either side.
function wallSpan(start, end, interior, exteriorSide) {
  const span = { start, end, interior };
  if (!interior && exteriorSide) span.exteriorSide = exteriorSide;
  return span;
}
const fullSpan = (interior, exteriorSide) => [wallSpan(0, 1, interior, exteriorSide)];

function explicitlyClassified(wall) {
  return wall.classification === 'interior' || wall.classification === 'exterior';
}

function spansFor(wall, frame, rooms, footprints, neighbors) {
  if (wall.classification === 'interior') return fullSpan(true);
  const explicitExterior = wall.classification === 'exterior';
  const assignedRooms = wall.roomIds.map(id => rooms.get(id));
  if (!frame.length || assignedRooms.some(room => !room || (!room.outdoor && !room.footprint))) return fullSpan(!explicitExterior);

  const contains = point => footprints.some(polygon => insideFootprint(point, polygon));
  const count = Math.min(256, Math.ceil(frame.length / .15));
  const centers = Array.from({ length: count }, (_, i) => centerAt(frame, (i + .5) / count));
  const assignedFootprints = assignedRooms.flatMap(({ footprint }) => footprint ? [footprint] : []);
  // A partition may meet the floor outline flush with its outer face,
  // leaving no floor to probe beyond it. A thicker parallel wall against
  // that side is evidence that the partition sits inside the envelope.
  const parallelBoundaries = neighbors.filter(({ frame: other, footprint }) => footprint &&
    other.halfThickness > frame.halfThickness &&
    Math.abs(frame.normal[0] * other.tangent[0] + frame.normal[1] * other.tangent[1]) < .02);
  let floorLeft = false, floorRight = false;
  const partitions = centers.map(center => {
    const left = hasFloor(frame, center, 1, contains), right = hasFloor(frame, center, -1, contains);
    floorLeft ||= left;
    floorRight ||= right;
    if (left === right) return left;
    return assignedFootprints.some(polygon => insideFootprint(center, polygon)) &&
      parallelBoundaries.some(({ frame: other }) => backsOntoBoundary(frame, center, left ? -1 : 1, other));
  });
  const unmapped = !wall.roomIds.length;
  if (explicitExterior || (!unmapped && !partitions.some(Boolean))) {
    // The outside faces away from the floor. Gaps at joins give no vote,
    // and floors on opposing sides make the whole span ambiguous.
    return fullSpan(false, Number(floorRight) - Number(floorLeft));
  }

  if (unmapped && (!footprints.length || ![frame.start, frame.end].every(point =>
    neighbors.some(({ frame: neighbor }) => joins(point, frame, neighbor))))) return fullSpan(true);

  const boundaries = [...footprints, ...neighbors.flatMap(({ footprint }) => footprint ? [footprint] : [])];
  const exposed = centers.map((center, i) => {
    if (partitions[i]) return 0;
    const left = openSide(frame, center, 1, boundaries);
    const right = openSide(frame, center, -1, boundaries);
    return Number(left) - Number(right);
  });

  if (unmapped) {
    // A joined enclosure with consistent exposure gives evidence for a facade
    // at a void or a stair landing, where neither face has a nearby room floor.
    const sides = [1, -1].map(sign => exposed.filter(side => side === sign).length);
    if (partitions.some(Boolean) || Math.max(...sides) <= count / 2 || sides.every(Boolean)) return fullSpan(true);
    return fullSpan(false, sides[0] ? 1 : -1);
  }

  // Gaps between traced room outlines are common at wall joins. Only cut away
  // a mixed span where the plan provides a meaningful run of exterior exposure.
  const spans = [];
  const minExterior = Math.min(frame.length / 2, Math.max(.3, 2 * frame.halfThickness));
  for (let start = 0; start < count;) {
    let exteriorSide = exposed[start];
    const exterior = exteriorSide !== 0;
    let end = start + 1;
    while (end < count && (exposed[end] !== 0) === exterior) {
      if (exposed[end] !== exteriorSide) exteriorSide = 0;
      end++;
    }
    const interior = !exterior || (end - start) / count * frame.length < minExterior;
    if (spans.at(-1)?.interior === interior) spans.at(-1).end = end / count;
    else spans.push(wallSpan(start / count, end / count, interior, exteriorSide));
    start = end;
  }
  return spans;
}

// Each span is a fractional interval along the canonical wall in level-plan coordinates.
export function modelWallClassifications(model) {
  const rooms = new Map();
  const footprintsByLevel = new Map();
  for (const room of model.rooms) {
    const { id, levelId } = room;
    const outdoor = isOutdoorRoom(room);
    const footprint = !outdoor && room.polygonMm?.length
      ? room.polygonMm.map(point => point.map(mm => mm / 1000)) : undefined;
    rooms.set(id, { outdoor, footprint, levelId });
    if (!footprint) continue;
    if (!footprintsByLevel.has(levelId)) footprintsByLevel.set(levelId, []);
    footprintsByLevel.get(levelId).push(footprint);
  }
  const wallsByLevel = new Map(), walls = [];
  for (const wall of model.walls) {
    const levelId = wall.levelId ?? rooms.get(wall.roomIds[0])?.levelId;
    const frame = wallFrame(wall.startMm.map(mm => mm / 1000), wall.endMm.map(mm => mm / 1000), wall.thicknessMm / 2000);
    // Railings and screens attached only to outdoor rooms don't enclose the house.
    const indoorBoundary = !wall.roomIds.length || wall.roomIds.some(id => !rooms.get(id)?.outdoor);
    const entry = { wall, frame, levelId, footprint: frame.length && indoorBoundary ? structuralFootprint(frame) : undefined };
    walls.push(entry);
    if (!wallsByLevel.has(levelId)) wallsByLevel.set(levelId, []);
    if (frame.length) wallsByLevel.get(levelId).push(entry);
  }

  const classifications = new Map();
  for (const { wall, frame, levelId } of walls) {
    const neighbors = (wallsByLevel.get(levelId) ?? []).filter(entry => entry.wall !== wall);
    const spans = spansFor(wall, frame, rooms, footprintsByLevel.get(levelId) ?? [], neighbors);
    classifications.set(wall.id, { startMm: wall.startMm, endMm: wall.endMm, spans });
  }

  // Tiny unmapped returns can lie entirely in the overlap of a facade joint.
  // A collinear, joined exterior wall identifies the facade at that overlap.
  const fullyExterior = new Set([...classifications].filter(([, { spans }]) => spans.every(span => !span.interior)).map(([id]) => id));
  for (const { wall, frame, levelId } of walls) {
    if (explicitlyClassified(wall) || wall.roomIds.length || !frame.length || frame.length > 2 * frame.halfThickness ||
        fullyExterior.has(wall.id)) continue;
    const continuation = wallsByLevel.get(levelId).some(({ wall: neighbor, frame: other }) =>
      neighbor !== wall && Math.abs(frame.tangent[0] * other.normal[0] + frame.tangent[1] * other.normal[1]) < .01 &&
      [frame.start, frame.end].every(point => joins(point, frame, other) &&
        Math.abs((point[0] - other.start[0]) * other.normal[0] + (point[1] - other.start[1]) * other.normal[1]) < .025) &&
      fullyExterior.has(neighbor.id));
    if (continuation) classifications.get(wall.id).spans = fullSpan(false);
  }
  return classifications;
}

export function modelInteriorWalls(model) {
  return new Set([...modelWallClassifications(model)]
    .filter(([, classification]) => classification.spans.every(span => span.interior))
    .map(([id]) => id));
}

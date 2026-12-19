// Classification is a presentation concern, not a change to the house model.
// All coordinates in this module are metres in one horizontal plane.
export function insideFootprint([x, z], polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, zi] = polygon[i], [xj, zj] = polygon[j];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

// Test immediately beyond the two wall faces, along the wall's actual span.
// A larger probe accommodates traced floor outlines that stop short of a wall.
// A single interior segment protects the entire wall, rather than obscuring a
// partition when the same structural wall also extends beyond the house.
export function hasFloorOnBothSides(start, end, halfThickness, contains) {
  const dx = end[0] - start[0], dz = end[1] - start[1], length = Math.hypot(dx, dz);
  if (!length) return false;
  const nx = -dz / length, nz = dx / length;
  const count = Math.min(256, Math.ceil(length / .25));
  for (let i = 0; i < count; i++) {
    const t = (i + .5) / count;
    const x = start[0] + dx * t, z = start[1] + dz * t;
    const occupied = sign => [.025, .15, .3].some(gap => {
      const offset = sign * (halfThickness + gap);
      return contains([x + nx * offset, z + nz * offset]);
    });
    if (occupied(1) && occupied(-1)) return true;
  }
  return false;
}

export function modelInteriorWalls(model) {
  const rooms = new Map(model.rooms.map(room => [room.id, room]));
  const byLevel = new Map();
  for (const room of rooms.values()) {
    if (!room.polygonMm?.length) continue;
    if (!byLevel.has(room.levelId)) byLevel.set(room.levelId, []);
    byLevel.get(room.levelId).push(room.polygonMm.map(point => point.map(mm => mm / 1000)));
  }
  const protectedIds = new Set();
  for (const wall of model.walls) {
    const footprints = byLevel.get(wall.levelId ?? rooms.get(wall.roomIds[0])?.levelId) ?? [];
    // An unmapped wall or adjoining room provides insufficient evidence to
    // cut that wall away. Multiple mapped rooms may border one exterior wall
    // on the same side, and should not protect that facade.
    const uncertain = !wall.roomIds.length || wall.roomIds.some(id => !rooms.get(id)?.polygonMm?.length);
    if (uncertain || hasFloorOnBothSides(wall.startMm.map(mm => mm / 1000),
      wall.endMm.map(mm => mm / 1000), wall.thicknessMm / 2000,
      point => footprints.some(polygon => insideFootprint(point, polygon)))) protectedIds.add(wall.id);
  }
  return protectedIds;
}

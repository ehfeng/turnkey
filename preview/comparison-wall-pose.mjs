import {planToScene} from '../lib/frame.mjs';
import {canonical, sameJson} from '../shared/project.mjs';
import {insideFootprint} from './wall-classification.mjs';

function paintInputs({model, design, catalog}) {
  const {walls, rooms, openings, finishes, ...geometry} = model;
  const colors = new Map((finishes ?? []).map(({id, color}) => [id, color.toLowerCase()]));
  const wallKeys = new Map(), wallColors = new Map();
  for (const {id, finishId, roomIds, ...wall} of walls) {
    // The card reassigns aliases in drawing order. Native replacement can move
    // a wall to the end and renumber every alias, even when only paint changes.
    const key = canonical({...wall, roomIds:[...roomIds].sort()});
    if (wallColors.has(key)) return;
    wallKeys.set(id, key);
    wallColors.set(key, colors.get(finishId) ?? '#ede7db');
  }
  return {
    wallColors,
    other: {
      ...geometry, catalog,
      rooms:rooms.map(({finishId, ...room}) => ({...room, color:colors.get(finishId) ?? '#d6cdc0'})),
      openings:openings.map(opening => ({...opening, wallId:wallKeys.get(opening.wallId)})),
      design:design && {...design, instances:design.instances.map(instance => instance.wallMount ? {
        ...instance, wallMount:{...instance.wallMount, wallId:wallKeys.get(instance.wallMount.wallId)},
      } : instance)},
    },
    wallKeys,
  };
}

function paintedWall(states) {
  const [a, b] = states.map(paintInputs);
  if (!a || !b || a.wallColors.size !== b.wallColors.size || !sameJson(a.other, b.other)) return;
  let changed;
  for (const [key, color] of a.wallColors) {
    if (!b.wallColors.has(key)) return;
    if (color === b.wallColors.get(key)) continue;
    if (changed) return;
    changed = key;
  }
  return states[0].model.walls.find(wall => a.wallKeys.get(wall.id) === changed);
}

function roomDepth(face, direction, polygon) {
  // Measure from a millimetre beyond the wall face through the room. The closest
  // outline crossing keeps the eye inside the room even for a shallow plan.
  const probe = face.map((value, axis) => value + direction[axis]);
  if (!insideFootprint(probe, polygon)) return 0;
  const cross = ([x, y], [u, v]) => x * v - y * u;
  let depth = Infinity;
  for (const [i, start] of polygon.entries()) {
    const edge = polygon[(i + 1) % polygon.length].map((value, axis) => value - start[axis]);
    const offset = start.map((value, axis) => value - face[axis]);
    const denominator = cross(direction, edge);
    if (Math.abs(denominator) < 1e-8) continue;
    const along = cross(offset, direction) / denominator;
    const distance = cross(offset, edge) / denominator;
    if (along >= 0 && along <= 1 && distance > 0) depth = Math.min(depth, distance);
  }
  return Number.isFinite(depth) ? depth : 0;
}

export function comparisonWallPose(states, roomId, fov) {
  const wall = paintedWall(states);
  if (!wall || roomId && !wall.roomIds.includes(roomId)) return;
  const {rooms, levels} = states[0].model;
  const linkedRooms = rooms.filter(room => wall.roomIds.includes(room.id));
  const level = levels.find(level => level.id === (wall.levelId ?? linkedRooms[0]?.levelId));
  if (!level) return;

  const [dx, dy] = wall.endMm.map((value, axis) => value - wall.startMm[axis]);
  const length = Math.hypot(dx, dy);
  if (!(length > 0)) return;
  const center = wall.startMm.map((value, axis) => (value + wall.endMm[axis]) / 2);
  let view;
  for (const sign of [1, -1]) {
    const direction = [-dy * sign / length, dx * sign / length];
    const face = center.map((value, axis) => value + wall.thicknessMm / 2 * direction[axis]);
    for (const room of linkedRooms) {
      if (roomId && room.id !== roomId || !room.polygonMm?.length) continue;
      const depth = roomDepth(face, direction, room.polygonMm);
      if (depth > Math.max(100, view?.depth ?? 0)) view = {face, direction, depth};
    }
  }
  if (!view) return;

  // Fit the face at the shared short-edge FOV. In a shallow room, a wider
  // lens keeps the wall in frame without moving behind the opposite wall.
  const fitDistance = 1.15 * Math.max(length, wall.heightMm) / (2 * Math.tan(fov * Math.PI / 360));
  const distance = Math.min(fitDistance, view.depth * .8);
  const eye = view.face.map((value, axis) => value + distance * view.direction[axis]);
  const height = level.elevationMm + wall.heightMm / 2;
  return {position:planToScene(...eye, height), target:planToScene(...view.face, height), zoom:distance / fitDistance};
}

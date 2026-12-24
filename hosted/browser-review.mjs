import {roomFaces} from '../preview/review-geometry.mjs';
import {reviewLocation} from '../preview/review-location.mjs';
import {clearWalkthroughFragment} from '../preview/walkthrough-link.mjs';

export function projectReview(state, descriptor) {
  const aliases = descriptor.wallRooms ?? {};
  const wallRooms = {};
  for (const room of state.model.rooms) {
    const register = aliases[room.id];
    if (!register || (register.levelId && register.levelId !== room.levelId)) continue;
    const current = roomFaces(state, room);
    const walls = [];
    for (const alias of register.walls ?? []) {
      const face = current.find(candidate => candidate.featureId === alias.featureId);
      if (face && alias.id) {
        walls.push({...face, id:alias.id, label:alias.label ?? alias.id, alias:alias.alias, landmark:alias.landmark});
      }
    }
    if (walls.length) wallRooms[room.id] = {walls};
  }
  // A recorded review on the exact model takes precedence over shared presentation defaults.
  state.review = {...state.review, lengthUnit: state.review?.lengthUnit ?? descriptor.lengthUnit,
    wallRooms:{...wallRooms,...state.review?.wallRooms}};
  state.reviewFixtures = {...descriptor.fixtures,...state.reviewFixtures};
  return state;
}

export function savedLayoutLocation(href, {revisionId, branch}) {
  const current = new URL(href);
  const next = reviewLocation(current, current.searchParams, revisionId);
  for (const key of ['designBranch','projectBranch','checkpoint','designCheckpoint','projectCheckpoint'])
    next.searchParams.delete(key);
  next.searchParams.set('branch', branch);
  const invite = new URLSearchParams(next.hash.slice(1));
  if (invite.has('room') && invite.has('token')) next.hash = '';
  return clearWalkthroughFragment(next);
}

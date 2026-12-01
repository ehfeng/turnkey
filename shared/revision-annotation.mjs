import { diffProjectStates } from './project-merge.mjs';
import { projectChangeGroups } from './project-change-groups.mjs';
import { projectError } from './project.mjs';

// The server calculates the required scopes. A declared purpose or source path
// alone cannot establish which rooms changed in a built design.
export function reviewDesignChanges(before, after, diff = diffProjectStates(before, after)) {
  const byRoom = Object.create(null), globalChanges = [];
  const sourceChanged = diff.some(change => change.path === '/source' || change.path.startsWith('/source/'));
  const designDiff = diff.filter(change => change.path !== '/source' && !change.path.startsWith('/source/'));
  const changes = projectChangeGroups(before, after, designDiff);
  function attribute(group) {
    if (!group.roomIds.length) globalChanges.push(group.summary);
    for (const roomId of group.roomIds) (byRoom[roomId] ??= []).push(group.summary);
  }
  for (const group of changes) {
    const rooms = new Set(group.roomIds);
    for (const state of [before, after]) {
      if (group.path.startsWith('/catalog/assets/@')) {
        for (const instance of state.design?.instances ?? []) {
          if (instance.assetRevision === group.objectId) rooms.add(instance.roomId);
        }
      }
      if (group.path.startsWith('/model/finishes/@')) {
        for (const room of state.model?.rooms ?? []) if (room.finishId === group.objectId) rooms.add(room.id);
        for (const wall of state.model?.walls ?? []) {
          if (wall.finishId === group.objectId) for (const id of wall.roomIds ?? []) rooms.add(id);
        }
      }
    }
    group.roomIds = [...rooms].sort();
    attribute(group);
  }
  let coverage = 'recorded';
  if (sourceChanged) {
    const oldBuild = before.source?.build, newBuild = after.source?.build;
    const oldRooms = oldBuild?.roomFingerprints ?? {}, newRooms = newBuild?.roomFingerprints ?? {};
    const rooms = new Set([...Object.keys(oldRooms), ...Object.keys(newRooms)]);
    for (const roomId of rooms) {
      if (oldRooms[roomId] === newRooms[roomId]) continue;
      const change = {kind:'geometry', objectId:roomId, roomIds:[roomId], summary:'Changed built room ' + roomId};
      changes.push(change);
      attribute(change);
    }
    const bothMeasured = oldBuild?.roomFingerprints != null && newBuild?.roomFingerprints != null;
    if (!bothMeasured) coverage = 'unattributed-source';
    if (!bothMeasured || oldBuild.sharedFingerprint !== newBuild.sharedFingerprint ||
        !changes.length) {
      const group = {kind:'source', objectId:null, roomIds:[], summary:bothMeasured ?
        'Changed shared project source or build' : 'Source or build changed with incomplete room attribution'};
      changes.push(group);
      attribute(group);
    }
  }
  return {changes, roomIds:Object.keys(byRoom).sort(), byRoom, shared:globalChanges.length > 0 || !changes.length, globalChanges, coverage};
}

export function validateRevisionAnnotation({intent, summaries}, report) {
  const validText = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 2048;
  if (!validText(intent)) throw projectError(400,'missing_intent','Describe why this design was changed (up to 2048 characters).');
  if (!Array.isArray(summaries)) throw projectError(400,'missing_summaries','Supply one TL;DR per affected room and shared scope.',{roomIds:report.roomIds, shared:report.shared});
  const required = new Set([...report.roomIds, ...(report.shared ? [null] : [])]);
  for (const row of summaries) {
    if (!row || !validText(row.text) || !required.delete(row.roomId)) {
      throw projectError(400,'invalid_summary','Use one brief summary per affected scope. Use null for shared changes.',{roomIds:report.roomIds, shared:report.shared});
    }
  }
  if (required.size) throw projectError(400,'missing_summaries','Summarize the remaining affected scopes.',{missing:[...required]});
  return {intent:intent.trim(), summaries:summaries.map(({roomId,text})=>({roomId,text:text.trim()}))};
}

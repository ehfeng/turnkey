import { normalizeDesignSnapshot } from '../shared/design.mjs';
import { copy, equal, projectError, required } from '../shared/project.mjs';
import { mergeProjectStates } from '../shared/project-merge.mjs';

function fields(object, allowed) {
  if (!object || typeof object !== 'object' || Array.isArray(object) ||
      Object.keys(object).some(key => !allowed.includes(key))) {
    throw projectError(400, 'invalid_edit', 'Unexpected edit fields.', { allowed });
  }
}

const poseFields = ['roomId', 'xMm', 'yMm', 'zMm', 'yawDeg'];
const itemFields = ['id', 'assetRevision', ...poseFields];

function furnitureIndex(state, id) {
  required(id, 'furniture ID');
  const index = state.design.instances.findIndex(item => item.id === id);
  if (index < 0) throw projectError(400, 'unknown_instance', 'Unknown furniture instance.', { id });
  return index;
}

function furnitureDependencies(state, edit) {
  const id = edit.instance?.id ?? edit.id;
  const instance = state.design.instances.find(item => item.id === id);
  const rooms = new Set([instance?.roomId, edit.instance?.roomId, edit.pose?.roomId].filter(Boolean));
  return {
    geometryRevision: state.design.geometryRevision,
    assetRevision: instance?.assetRevision ?? null,
    roomId: instance?.roomId ?? null,
    rooms: [...rooms].map(id => state.model?.rooms?.find(room => room.id === id) ?? null),
  };
}

export const furnitureEditTypes = {
  move_furniture: {
    dependencies: furnitureDependencies,
    apply(state, edit) {
      fields(edit, ['type', 'id', 'pose']);
      fields(edit.pose, poseFields);
      if (!Object.keys(edit.pose).length) throw projectError(400, 'invalid_edit', 'Supply at least one pose field.');
      for (const [field,value] of Object.entries(edit.pose)) {
        if (field === 'roomId') required(value,'room ID');
        else if (!Number.isFinite(value)) throw projectError(400,'invalid_edit','Pose coordinates must be finite.',{field});
      }
      Object.assign(state.design.instances[furnitureIndex(state, edit.id)], edit.pose);
      return [edit.id];
    },
  },
  place_furniture: {
    dependencies: furnitureDependencies,
    apply(state, edit) {
      fields(edit, ['type', 'instance']);
      fields(edit.instance, itemFields);
      const id = required(edit.instance.id, 'furniture ID');
      if (state.design.instances.some(item => item.id === id)) {
        throw projectError(400, 'duplicate_instance', 'Furniture ID already exists.', { id });
      }
      const checked = normalizeDesignSnapshot({...state.design,instances:[edit.instance]});
      state.design.instances.push(checked.instances[0]);
      return [id];
    },
  },
  remove_furniture: {
    dependencies: furnitureDependencies,
    apply(state, edit) {
      fields(edit, ['type', 'id']);
      state.design.instances.splice(furnitureIndex(state, edit.id), 1);
      return [edit.id];
    },
  },
};

export function editConflict(op, currentHeadRevisionId, conflicts, affectedObjectIds = []) {
  return projectError(409, 'edit_conflict', 'Reconcile this edit with the current branch state.', {
    branch: op.branch, baseRevisionId: op.baseRevisionId, currentHeadRevisionId, affectedObjectIds, conflicts,
  });
}

// Edit descriptors are trusted, synchronous, deterministic project capabilities. Each
// applies a single user command. Dependencies identify data read but not necessarily
// written (e.g. the wall on which an opening is placed). Clients cannot omit checks.
export function applyTypedBatch(types, observedState, headState, op, currentHeadRevisionId, projectId) {
  if (!Array.isArray(op.edits) || !op.edits.length || op.edits.length > 100) {
    throw projectError(400, 'invalid_edit', 'Supply a batch of 1–100 typed edits.');
  }
  const context = { actor: op.actor, operationId: op.operationId, projectId, branch: op.branch };
  let observed = copy(observedState), candidate = headState;
  const affected = new Set();
  for (const edit of op.edits) {
    const handler = types.get(edit?.type);
    if (!handler) throw projectError(400, 'unsupported_edit', 'Unknown project edit type.', { type: edit?.type ?? null });
    const next = copy(observed);
    const ids = handler.apply(next, edit, context) ?? [];
    if (!Array.isArray(ids)) throw projectError(500, 'invalid_edit_handler', 'An edit handler must synchronously return its affected IDs.');
    ids.forEach(id => affected.add(required(id, 'affected object ID')));
    // Replay of acknowledged local prerequisites reconstructs the editor's own
    // working copy, deliberately excluding unrelated peer edits present at receipt time.
    if (candidate !== null) {
      if (handler.dependencies) {
        const before = handler.dependencies(observed, edit), current = handler.dependencies(candidate, edit);
        if (!equal(before, current)) {
          throw editConflict(op, currentHeadRevisionId, [{ type: edit.type, kind:'dependency', base:before, current }], ids);
        }
      }
      const merged = mergeProjectStates(observed, candidate, next);
      if (merged.conflicts.length) throw editConflict(op, currentHeadRevisionId, merged.conflicts, ids);
      candidate = merged.candidate;
    }
    observed = next;
  }
  return { state: candidate ?? observed, affectedObjectIds: [...affected] };
}

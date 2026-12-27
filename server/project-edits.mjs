import { designInstanceFields, designPoseFields, normalizeDesignSnapshot, normalizeWallMount } from '../shared/design.mjs';
import { furnitureDependencies as roomFrame, modelEditTypes, requirePlacementFrame } from '../shared/project-model.mjs';
import { copy, equal, evaluateProjectState, normalizeProjectState, projectError, required } from '../shared/project.mjs';
import { diffProjectStates, mergeProjectStates } from '../shared/project-merge.mjs';

function fields(object, allowed) {
  if (!object || typeof object !== 'object' || Array.isArray(object) ||
      Object.keys(object).some(key => !allowed.includes(key))) {
    throw projectError(400, 'invalid_edit', 'Unexpected edit fields.', { allowed });
  }
}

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
    rooms: [...rooms].map(id => roomFrame(state,id)),
  };
}

export const furnitureEditTypes = {
  move_furniture: {
    dependencies: furnitureDependencies,
    apply(state, edit) {
      fields(edit, ['type', 'id', 'pose']);
      fields(edit.pose, designPoseFields);
      if (!Object.keys(edit.pose).length) throw projectError(400, 'invalid_edit', 'Supply at least one pose field.');
      for (const [field,value] of Object.entries(edit.pose)) {
        if (field === 'roomId') required(value,'room ID');
        else if (field === 'wallMount') normalizeWallMount(value);
        else if (field === 'supportInstanceId') { if (value!==null) required(value,'support instance ID'); }
        else if (!Number.isFinite(value)) throw projectError(400,'invalid_edit','Pose coordinates must be finite.',{field});
      }
      const instance=state.design.instances[furnitureIndex(state, edit.id)];
      Object.assign(instance, edit.pose);
      requirePlacementFrame(state,instance);
      return [edit.id];
    },
  },
  place_furniture: {
    dependencies: furnitureDependencies,
    apply(state, edit) {
      fields(edit, ['type', 'instance']);
      fields(edit.instance, designInstanceFields);
      const id = required(edit.instance.id, 'furniture ID');
      if (state.design.instances.some(item => item.id === id)) {
        throw projectError(400, 'duplicate_instance', 'Furniture ID already exists.', { id });
      }
      const checked = normalizeDesignSnapshot({...state.design,instances:[edit.instance]});
      requirePlacementFrame(state,checked.instances[0]);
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
function prepareBatch(types, observedState, headState, op, currentHeadRevisionId, projectId) {
  if (!Array.isArray(op.edits) || !op.edits.length || op.edits.length > 100) {
    throw projectError(400, 'invalid_edit', 'Supply a batch of 1–100 typed edits.');
  }
  const context = { actor: op.actor, operationId: op.operationId, projectId, branch: op.branch };
  // Only built-ins have a known write component. When no peer intervened,
  // isolate each touched component once. Normalization still copies and
  // validates the entire result. Custom handlers and rebases need separate
  // snapshots, even when a handler overrides a built-in name.
  const direct = (headState === null || headState === observedState) && op.edits.every(edit => {
    const handler = types.get(edit?.type);
    return handler && (handler === modelEditTypes[edit.type] || handler === furnitureEditTypes[edit.type]);
  });
  let observed = direct ? {...observedState} : copy(observedState);
  let candidate = headState === observedState ? observed : headState;
  const affected = new Set();
  for (const edit of op.edits) {
    const handler = types.get(edit?.type);
    if (!handler) throw projectError(400, 'unsupported_edit', 'Unknown project edit type.', { type: edit?.type ?? null });
    const next = direct ? observed : copy(observed);
    if (direct) {
      const field = handler === furnitureEditTypes[edit.type] ? 'design' : handler.component ?? 'model';
      if (next[field] !== undefined && next[field] === observedState[field]) next[field] = copy(next[field]);
    }
    const ids = handler.apply(next, edit, context) ?? [];
    if (!Array.isArray(ids)) throw projectError(500, 'invalid_edit_handler', 'An edit handler must synchronously return its affected IDs.');
    ids.forEach(id => affected.add(required(id, 'affected object ID')));
    // Replay of acknowledged local prerequisites reconstructs the editor's own
    // working copy, deliberately excluding unrelated peer edits present at receipt time.
    if (candidate !== null && (candidate === observed || equal(observed,candidate))) {
      candidate = next;
    } else if (candidate !== null) {
      if (handler.dependencies) {
        const before = handler.dependencies(observed, edit), current = handler.dependencies(candidate, edit);
        if (!equal(before, current)) {
          throw editConflict(op, currentHeadRevisionId, [{ type: edit.type, kind:'dependency', base:before, current }], ids);
        }
      }
      const merged = mergeProjectStates(observed, candidate, next, {}, {checkRelationships:false});
      if (merged.conflicts.length) throw editConflict(op, currentHeadRevisionId, merged.conflicts, ids);
      // An explicit assignment may have been a no-op on the author's base.
      // Three-way diff alone cannot distinguish it from a field the author never
      // touched. Check the command's actual effect against the reconciled value.
      const replay = copy(candidate);
      try { handler.apply(replay,edit,context); }
      catch (error) {
        if (!Number.isInteger(error.status) || error.status >= 500) throw error;
        throw editConflict(op,currentHeadRevisionId,[{type:edit.type,kind:'dependency',message:error.message}],ids);
      }
      if (!equal(replay,merged.candidate)) {
        throw editConflict(op,currentHeadRevisionId,[{type:edit.type,kind:'incompatible_edit',
          changes:diffProjectStates(merged.candidate,replay)}],ids);
      }
      candidate = merged.candidate;
    }
    observed = next;
  }
  return {observed,candidate,affectedObjectIds:[...affected]};
}

// A proposal runs only on its pinned base. It cannot reconcile with a new head.
export function evaluateTypedBatch(types, base, op, projectId) {
  const {observed,affectedObjectIds} = prepareBatch(types,base,null,op,op.baseRevisionId,projectId);
  return {...evaluateProjectState(observed),affectedObjectIds};
}

export function applyTypedBatch(types, observedState, headState, op, currentHeadRevisionId, projectId) {
  const {observed,candidate,affectedObjectIds} = prepareBatch(types,observedState,headState,op,currentHeadRevisionId,projectId);
  // The submitted batch must make sense on its observed base in its own right.
  // A draft may temporarily break a relationship between two edits in the batch.
  const authored = normalizeProjectState(observed,{validatedParent:observedState});
  if (candidate === null || candidate === observed) return {state:authored,affectedObjectIds};
  try {
    return {state:normalizeProjectState(candidate,{validatedParent:headState}),affectedObjectIds};
  } catch (error) {
    if (error.status !== 400) throw error;
    throw editConflict(op,currentHeadRevisionId,[{kind:'validation',code:error.code,message:error.message,details:error.details}],affectedObjectIds);
  }
}

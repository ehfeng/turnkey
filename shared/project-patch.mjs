import {copy, sameJson} from './project.mjs';
import {checkProjectExtensions} from './project-extensions.mjs';

// Apply the exact-state diff emitted by diffProjectStates to a private clone.
// Reject stale values so the session can fetch the exact revision instead.
export function applyProjectPatch(state, changes) {
  const result = structuredClone(state), orders = [];
  let extensionsChanged = false;
  const invalid = () => { throw new Error('The change does not apply to this project state.'); };
  function checkBefore(change,present,value) {
    if (present !== change.present.before || (present && !sameJson(value,change.before))) invalid();
  }
  for (const change of changes) {
    if (typeof change?.path !== 'string' || !change.path.startsWith('/')) invalid();
    const {before,after} = change.present ?? {};
    if (typeof before !== 'boolean' || typeof after !== 'boolean' || (!before && !after)) invalid();
    // Null is a value. A missing payload cannot stand in for one.
    if (before && (!Object.hasOwn(change,'before') || change.before === undefined)) invalid();
    if (after && (!Object.hasOwn(change,'after') || change.after === undefined)) invalid();
    const path = change.path.slice(1).split('/').map(key => key.replaceAll('~1','/').replaceAll('~0','~'));
    if (path[0] === 'extensions') {
      // Only an empty container can be created or removed. The full entry,
      // including its version, must pass checkBefore for every namespace edit.
      if (path.length > 2) invalid();
      if (path.length === 1 && (before === after || !sameJson(before ? change.before : change.after,{}))) invalid();
      extensionsChanged = true;
    }
    let container = result;
    for (const step of path.slice(0,-1)) {
      if (Array.isArray(container) && step.startsWith('@')) container = container.find(row => row.id === step.slice(1));
      else if (container && Object.hasOwn(container,step)) container = container[step];
      else invalid();
    }
    const key = path.at(-1);
    if (!container || typeof container !== 'object') invalid();
    if (Array.isArray(container) && key === '$order') {
      // The diff emits order before row changes. Check it now, reorder after edits.
      if (!after) invalid();
      checkBefore(change,true,container.map(row => row.id));
      orders.push({container,change});
      continue;
    }
    if (Array.isArray(container)) {
      if (!key.startsWith('@')) invalid();
      const id = key.slice(1), index = container.findIndex(row => row.id === id);
      checkBefore(change,index !== -1,container[index]);
      if (!after) container.splice(index,1);
      else if (change.after?.id !== id) invalid();
      else if (index === -1) container.push(structuredClone(change.after));
      else container[index] = structuredClone(change.after);
    } else {
      checkBefore(change,Object.hasOwn(container,key),container[key]);
      if (after) Object.defineProperty(container,key,{value:structuredClone(change.after),enumerable:true,configurable:true,writable:true});
      else delete container[key];
    }
  }
  for (const {container,change} of orders) {
    const rows = new Map(container.map(row => [row.id,row]));
    if (!Array.isArray(change.after) || change.after.length !== rows.size || change.after.length !== new Set(change.after).size) invalid();
    change.after.forEach((id,index) => { if (!rows.has(id)) invalid(); container[index] = rows.get(id); });
  }
  if (extensionsChanged && Object.hasOwn(result,'extensions')) {
    // Validate at the original JSON depth, after all additions and removals.
    const {extensions} = copy({extensions:result.extensions});
    checkProjectExtensions(extensions);
    result.extensions = extensions;
  }
  return result;
}

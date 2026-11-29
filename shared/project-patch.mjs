// Apply the exact-state diff emitted by diffProjectStates to a private clone.
// Ordered ID lists have separate record and order operations in that format.
export function applyProjectPatch(state, changes) {
  const result = structuredClone(state), orders = [];
  const invalid = () => { throw new Error('The change does not apply to this project state.'); };
  for (const change of changes) {
    if (typeof change.path !== 'string' || !change.path.startsWith('/')) invalid();
    const path = change.path.slice(1).split('/').map(key => key.replaceAll('~1','/').replaceAll('~0','~'));
    let container = result;
    for (const step of path.slice(0,-1)) {
      if (Array.isArray(container) && step.startsWith('@')) container = container.find(row => row.id === step.slice(1));
      else if (container && Object.hasOwn(container,step)) container = container[step];
      else invalid();
    }
    const key = path.at(-1);
    if (!container || typeof container !== 'object') invalid();
    if (Array.isArray(container) && key === '$order') { orders.push({container,change}); continue; }
    if (Array.isArray(container)) {
      if (!key.startsWith('@')) invalid();
      const id = key.slice(1), index = container.findIndex(row => row.id === id);
      if ((index !== -1) !== change.present.before) invalid();
      if (!change.present.after) container.splice(index,1);
      else if (change.after?.id !== id) invalid();
      else if (index === -1) container.push(structuredClone(change.after));
      else container[index] = structuredClone(change.after);
    } else {
      if (Object.hasOwn(container,key) !== change.present.before) invalid();
      if (change.present.after) Object.defineProperty(container,key,{value:structuredClone(change.after),enumerable:true,configurable:true,writable:true});
      else delete container[key];
    }
  }
  for (const {container,change} of orders) {
    const rows = new Map(container.map(row => [row.id,row]));
    if (!Array.isArray(change.after) || change.after.length !== rows.size || change.after.length !== new Set(change.after).size) invalid();
    change.after.forEach((id,index) => { if (!rows.has(id)) invalid(); container[index] = rows.get(id); });
  }
  return result;
}

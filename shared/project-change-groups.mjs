// Keep machine-readable field changes alongside summaries for a reviewer.
// Multiple memberships and shared walls can place one change in several rooms.
const kinds = {constraints:'clearance constraint',instances:'furniture',rooms:'room',levels:'level',walls:'wall',openings:'opening',pins:'pin',
  memberships:'board membership',floorPlans:'floor plan',measurements:'measurement',decisions:'decision',
  finishes:'finish',assets:'asset',evidence:'evidence',permits:'permit'};
const pointer = parts => '/' + parts.map(key=>key.replaceAll('~','~0').replaceAll('/','~1')).join('/');

export function projectChangeGroups(before, after, changes) {
  const indexed = new WeakMap(), groups = new Map(), pinRooms = new Map();
  function byId(rows,id) {
    if (!Array.isArray(rows)) return undefined;
    if (!indexed.has(rows)) indexed.set(rows,new Map(rows.map(row=>[row?.id,row])));
    return indexed.get(rows).get(id);
  }
  function locate(state,parts) {
    let value = state;
    for (const part of parts) value = Array.isArray(value) ? byId(value,part.slice(1)) : value?.[part];
    return value;
  }
  for (const state of [before,after]) {
    const memberships = state.boards?.memberships;
    if (!Array.isArray(memberships)) continue;
    for (const row of memberships) {
      if (typeof row?.pinId !== 'string' || typeof row.roomId !== 'string') continue;
      if (!pinRooms.has(row.pinId)) pinRooms.set(row.pinId,new Set());
      pinRooms.get(row.pinId).add(row.roomId);
    }
  }
  for (const change of changes) {
    const parts = change.path.slice(1).split('/').map(key=>key.replaceAll('~1','/').replaceAll('~0','~'));
    if (parts[0]==='extensions') {
      // The empty-map marker is only useful to a reviewer on its own.
      if (parts.length===1 && changes.some(item=>item.path.startsWith('/extensions/'))) continue;
      const action = !change.present.before ? 'Added' : !change.present.after ? 'Removed' : 'Updated';
      const label = parts.length===1 ? 'extensions' : 'extension '+parts[1];
      groups.set(change.path,{path:change.path,objectId:null,kind:'extension',roomIds:[],summary:action+' '+label,changes:[change]});
      continue;
    }
    // An addition or deletion also emits an order diff. Surface a separate
    // collection summary only when the surviving records actually changed order.
    if (parts.at(-1)==='$order' && Array.isArray(change.before) && Array.isArray(change.after)) {
      const oldIds = new Set(change.before), newIds = new Set(change.after);
      const oldOrder = change.before.filter(id=>newIds.has(id));
      if (change.after.filter(id=>oldIds.has(id)).every((id,i)=>id===oldOrder[i])) continue;
    }
    const index = parts.findLastIndex(key=>key.startsWith('@'));
    const objectId = index < 0 ? null : parts[index].slice(1);
    const path = index < 0 ? parts : parts.slice(0,index+1);
    const key = pointer(path);
    if (!groups.has(key)) {
      const collection = parts[index-1];
      const kind = kinds[collection] ?? collection ?? (parts.at(-1)==='$order' ? parts.at(-2) : parts[0]);
      const previous = locate(before,path), current = locate(after,path);
      const roomIds = new Set();
      for (const [row,state] of [[previous,before],[current,after]]) {
        if (typeof row?.roomId === 'string') roomIds.add(row.roomId);
        if (collection==='rooms' && objectId) roomIds.add(objectId);
        for (const id of (Array.isArray(row?.roomIds) ? row.roomIds : [])) if (typeof id === 'string') roomIds.add(id);
        if (collection==='openings' && row?.wallId) {
          for (const id of byId(state.model?.walls,row.wallId)?.roomIds ?? []) roomIds.add(id);
        }
        if (collection==='constraints' || key==='/model/constraints') {
          for (const rule of (Array.isArray(row)?row:[row])) {
            for (const id of rule?.instanceIds ?? []) {
              const roomId=byId(state.design?.instances,id)?.roomId;
              if (roomId) roomIds.add(roomId);
            }
          }
        }
        if (collection==='pins') for (const id of pinRooms.get(objectId) ?? []) roomIds.add(id);
      }
      const action = parts.at(-1)==='$order' ? 'Reordered' : previous === undefined ? 'Added' : current === undefined ? 'Removed' : 'Updated';
      const label = [current?.name,current?.title,previous?.name,previous?.title,objectId].find(value=>typeof value==='string');
      groups.set(key,{path:key,objectId,kind,roomIds:[...roomIds].sort(),summary:[action,kind,label].filter(Boolean).join(' '),changes:[]});
    }
    groups.get(key).changes.push(change);
  }
  return [...groups.values()];
}

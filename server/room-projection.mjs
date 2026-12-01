// Room views select authored feature subtrees from the assembled level. The
// whole-house document stays intact. Keep ancestor transforms and only the
// resources actually referenced by the selected nodes.
const tags=['itemId','featureId','openingId','roomId','wallId'];
const resourceTables=['geometries','materials','textures','images','animations','shapes','skeletons','nodes'];

export function roomProjection(document,roomId,scope={}) {
  const selectors=new Map(tags.map(key=>[key,new Set(scope[key]??[])]));
  if(!Object.hasOwn(scope,'roomId')) selectors.get('roomId').add(roomId);
  function select(node) {
    const data=node.userData??{};
    const present=tags.filter(key=>typeof data[key]==='string');
    // A wall can cross several rooms. An explicit item identity is more
    // specific than its mounting wall, e.g. two windows on opposite ends.
    if(present.length) {
      if(present.some(key=>key!=='wallId' && selectors.get(key).has(data[key]))) return node;
      if(present.every(key=>key==='wallId') && selectors.get('wallId').has(data.wallId)) return node;
    }
    const children=(node.children??[]).map(select).filter(Boolean);
    if(!children.length) return null;
    return {...node,children};
  }
  const object=select(document.object);
  if(!object) return null;
  const needed=new Set(),resources=new Map();
  for(const key of resourceTables) for(const row of document[key]??[]) resources.set(row.uuid,row);
  function visit(value) {
    if(typeof value==='string' && resources.has(value) && !needed.has(value)) {
      needed.add(value);visit(resources.get(value));
    } else if(value && typeof value==='object' && !ArrayBuffer.isView(value)) {
      // Geometry attributes, pixel bytes, and transform arrays contain only numbers.
      if(Array.isArray(value) && typeof value[0]==='number') return;
      for(const child of Object.values(value)) visit(child);
    }
  }
  visit(object);
  const result={...document,object};
  for(const key of resourceTables) if(document[key]) result[key]=document[key].filter(row=>needed.has(row.uuid));
  return result;
}

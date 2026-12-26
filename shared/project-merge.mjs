import { canonical, copy, equal, projectError, recordsOnly, sameJson } from './project.mjs';
import { modelRelationships, recordRelationships } from './project-model.mjs';
const absent = Symbol('absent');
const object = v => v && v !== absent && typeof v === 'object' && !Array.isArray(v);
const idList = v => Array.isArray(v) && v.every(x => object(x) && typeof x.id === 'string');
const pointer = parts => '/' + parts.map(x => x.replaceAll('~','~0').replaceAll('/','~1')).join('/');
const extensionEntry = path => path.length===2 && path[0]==='extensions';

// With the same relative order on shared survivors, the ordering graph is
// just two chains with shared anchors. Between anchors the existing FIFO
// traversal alternates independent insertions, starting with the target.
function alignedOrder(target, source, merged) {
  const left = [...target.keys()].filter(id => merged.has(id));
  const right = [...source.keys()].filter(id => merged.has(id));
  const order = [];
  let i = 0, j = 0;
  while (i < left.length || j < right.length) {
    const x = left[i], y = right[j];
    if (x === y) {
      order.push(x);
      i++;
      j++;
    } else {
      const takeLeft = x !== undefined && !source.has(x);
      const takeRight = y !== undefined && !target.has(y);
      if (!takeLeft && !takeRight) return null;
      if (takeLeft) order.push(left[i++]);
      if (takeRight) order.push(right[j++]);
    }
  }
  return order;
}

export function mergeProjectStates(base, target, source, resolutions = {}, {checkRelationships = true} = {}) {
  const conflicts = [], used = new Set();
  // sameJson() needs valid states. Check each one here, not at every level.
  if (!equal(target,source)) canonical(base);
  function merge(b,t,s,path) {
    // Match the initializers used by typed edits. Independent additions to
    // previously empty collections still have row identities. Leave unknown
    // JSON and explicit deletions to the usual three-way conflict rules.
    const [component,group]=path;
    if (base.model && (b===absent || (component==='catalog' && b===null))) {
      if (path.length===1 && ['records','catalog'].includes(component) && object(t) && object(s)) b={};
      if (path.length===2 && (component==='records' || (component==='catalog' && group==='assets') ||
          (component==='model' && ['finishes','meshes','calibrations','constraints'].includes(group))) &&
          idList(t) && idList(s)) b=[];
    }
    if (sameJson(t,s)) return t;
    if (sameJson(b,t)) return s;
    if (sameJson(b,s)) return t;
    // Only the namespace has an identity. Never merge a version or dependency
    // declaration separately from its payload, even for ID-shaped arrays.
    if (extensionEntry(path)) return conflict(b,t,s,path);
    // Omitting the map deletes its existing entries, but must not conflict
    // with adding a different namespace on the other side.
    const extensionMap = path.length===1 && component==='extensions';
    // Typed removal omits the map after the last entry. Match that replay
    // when two peers delete different entries, unless a side explicitly kept {}.
    const preserveEmpty = extensionMap && (sameJson(t,{}) || sameJson(s,{}));
    if (extensionMap) {
      if (b===absent) b={};
      if (t===absent) t={};
      if (s===absent) s={};
    }
    if (object(b) && object(t) && object(s)) {
      const result = {};
      for (const key of [...new Set([...Object.keys(b),...Object.keys(t),...Object.keys(s)])].sort()) {
        const child = merge(Object.hasOwn(b,key)?b[key]:absent,Object.hasOwn(t,key)?t[key]:absent,Object.hasOwn(s,key)?s[key]:absent,[...path,key]);
        if (child !== absent) result[key] = child;
      }
      return extensionMap && !preserveEmpty && !Object.keys(result).length ? absent : result;
    }
    if (idList(b) && idList(t) && idList(s)) {
      const maps = [b,t,s].map(rows => new Map(rows.map(row => [row.id,row])));
      const fallback = [...new Set([...t.map(x=>x.id), ...s.map(x=>x.id)])];
      const merged = new Map(fallback.map(id => [id,merge(...maps.map(m => m.has(id)?m.get(id):absent),[...path,'@'+id])]).filter(([,v])=>v!==absent));
      if (maps[1].size === t.length && maps[2].size === s.length) {
        const order = alignedOrder(maps[1], maps[2], merged);
        if (order) return order.map(id => merged.get(id));
      }
      const ids = [...merged.keys()], positions=[b,t,s].map(list=>new Map(list.map((row,i)=>[row.id,i])));
      const edges=new Map(ids.map(id=>[id,new Set()])), incoming=new Map(ids.map(id=>[id,0]));
      let incompatible=false;
      // Relative order is merged separately from record contents. Independent
      // insertions can combine; cycles or contradictory insertions require review.
      for(let i=0;i<ids.length;i++) for(let j=i+1;j<ids.length;j++) {
        const x=ids[i],y=ids[j];
        const [bo,to,so]=positions.map(m=>m.has(x)&&m.has(y)?m.get(x)<m.get(y):undefined);
        let chosen;
        if(to===undefined)chosen=so;else if(so===undefined)chosen=to;
        else if(to===so)chosen=to;else if(bo===to)chosen=so;else if(bo===so)chosen=to;else incompatible=true;
        if(chosen!==undefined){const from=chosen?x:y,toId=chosen?y:x;edges.get(from).add(toId);incoming.set(toId,incoming.get(toId)+1);}
      }
      const ready=ids.filter(id=>incoming.get(id)===0), order=[];
      while(ready.length){const id=ready.shift();order.push(id);for(const next of edges.get(id)){incoming.set(next,incoming.get(next)-1);if(incoming.get(next)===0)ready.push(next);}}
      if(order.length!==ids.length)incompatible=true;
      let resolvedOrder=order;
      if(incompatible) {
        resolvedOrder=conflict(b.map(x=>x.id).filter(id=>merged.has(id)),t.map(x=>x.id).filter(id=>merged.has(id)),s.map(x=>x.id).filter(id=>merged.has(id)),[...path,'$order'],'ordering');
        // Choosing one side's order retains independent additions from the other.
        if(!Array.isArray(resolvedOrder)||resolvedOrder.some(id=>typeof id!=='string'||!merged.has(id))||new Set(resolvedOrder).size!==resolvedOrder.length) throw projectError(400,'invalid_resolution','Order resolution must contain unique surviving record IDs.');
        resolvedOrder=[...resolvedOrder,...ids.filter(id=>!resolvedOrder.includes(id))];
      }
      return resolvedOrder.map(id=>merged.get(id));
    }
    return conflict(b,t,s,path);
  }
  function conflict(b,t,s,path,kind) {
    const id = pointer(path), resolution = Object.hasOwn(resolutions,id) ? resolutions[id] : null;
    const extension = extensionEntry(path);
    const choices = extension ? ['target','source'] : ['base','target','source','value','delete'];
    if (resolution) {
      used.add(id);
      if (extension && (!choices.includes(resolution.choice) || Object.keys(resolution).some(key=>key!=='choice')))
        throw projectError(400,'invalid_resolution','Choose the entire target or source extension.',{path:id});
      if (resolution.choice === 'target') return t;
      if (resolution.choice === 'source') return s;
      if (resolution.choice === 'base') return b;
      if (resolution.choice === 'value' && Object.hasOwn(resolution,'value')) return copy(resolution.value);
      if (resolution.choice === 'delete') return absent;
      throw projectError(400,'invalid_resolution','Choose base, target, source, value, or delete.',{path:id});
    }
    conflicts.push({id,path:id,entityId:[...path].reverse().find(x=>x.startsWith('@'))?.slice(1)??null,
      kind:kind??(b===absent?'add/add':t===absent||s===absent?'edit/delete':'value'),
      base:b===absent?null:copy(b),target:t===absent?null:copy(t),source:s===absent?null:copy(s),
      present:{base:b!==absent,target:t!==absent,source:s!==absent},choices});
    return t;
  }
  // A structural merge may combine individually valid branches into a broken
  // relationship. Present connected records together so choosing either side
  // can restore, remove, or reconcile both endpoints atomically.
  const candidate = copy(merge(base,target,source,[]));
  if (candidate.model && checkRelationships) {
    const groups = [];
    const issues=recordsOnly(candidate,target) ? recordRelationships(candidate.model,candidate.records) :
      modelRelationships(candidate.model,candidate.records,candidate.design,candidate.catalog);
    for (const issue of issues) {
      const entities = new Map(issue.entities.map(entity=>[canonical(entity),entity]));
      const group = {entities, issues:[issue]};
      for (let i=groups.length-1;i>=0;i--) {
        if ([...groups[i].entities.keys()].some(key=>entities.has(key))) {
          for (const [key,entity] of groups[i].entities) entities.set(key,entity);
          group.issues.push(...groups[i].issues);
          groups.splice(i,1);
        }
      }
      groups.push(group);
    }
    for (const {entities, issues} of groups) {
      const refs = [...entities].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([,r])=>r);
      const id = pointer(['$relationships',...refs.map(r=>canonical([r.component,r.group,r.id]))]);
      const snapshot = state => refs.map(({component,group,id}) => state[component]?.[group]?.find(row=>row.id===id) ?? null);
      const values = {base:snapshot(base),target:snapshot(target),source:snapshot(source)};
      const resolution = resolutions[id];
      if (!resolution) {
        conflicts.push({id,path:id,kind:issues[0].kind,entityId:issues[0].entities[0].id,
          entities:refs,issues,...values,present:{base:true,target:true,source:true},choices:['base','target','source','value']});
        continue;
      }
      used.add(id);
      const rows = resolution.choice === 'value' ? resolution.value : Object.hasOwn(values,resolution.choice) ? values[resolution.choice] : null;
      if (!Array.isArray(rows) || rows.length!==refs.length || rows.some((row,i)=>row!==null&&(!object(row)||row.id!==refs[i].id))) {
        throw projectError(400,'invalid_resolution','Resolve each linked record by its corresponding ID, using null to remove it.',{path:id,entities:refs});
      }
      refs.forEach(({component,group,id},i)=>{
        const row=rows[i],list=candidate[component]?.[group];
        const index=list?.findIndex(item=>item.id===id)??-1;
        if (row===null) { if (index>=0) list.splice(index,1); }
        else if (index>=0) list[index]=copy(row);
        else { candidate[component]??={}; candidate[component][group]??=[]; candidate[component][group].push(copy(row)); }
      });
    }
  }
  for (const id of Object.keys(resolutions)) if (!used.has(id)) throw projectError(400,'unknown_conflict','Resolution does not identify a conflict.',{path:id});
  return {candidate,conflicts};
}

export function diffProjectStates(before,after) {
  const changes = [];
  if (equal(before,after)) return changes;
  function record(a,b,path) {
    changes.push({path:pointer(path),before:a===absent?null:copy(a),after:b===absent?null:copy(b),present:{before:a!==absent,after:b!==absent}});
  }
  function visit(a,b,path) {
    if (sameJson(a,b)) return;
    if (extensionEntry(path)) return record(a,b,path);
    // Emit an empty container change before additions or after removals.
    // Patches preserve {} vs omission while reviews see each namespace.
    if (path.length===1 && path[0]==='extensions') {
      if (a===absent) { record(absent,{},path); a={}; }
      if (b===absent) { visit(a,{},path); return record({},absent,path); }
    }
    if (object(a)&&object(b)) {
      for(const key of [...new Set([...Object.keys(a),...Object.keys(b)])].sort()) visit(Object.hasOwn(a,key)?a[key]:absent,Object.hasOwn(b,key)?b[key]:absent,[...path,key]);
    } else if (idList(a)&&idList(b)) {
      if(!sameJson(a.map(x=>x.id),b.map(x=>x.id))) changes.push({path:pointer([...path,'$order']),before:a.map(x=>x.id),after:b.map(x=>x.id),present:{before:true,after:true}});
      const am=new Map(a.map(x=>[x.id,x])),bm=new Map(b.map(x=>[x.id,x]));
      for(const id of [...new Set([...am.keys(),...bm.keys()])].sort()) visit(am.has(id)?am.get(id):absent,bm.has(id)?bm.get(id):absent,[...path,'@'+id]);
    } else record(a,b,path);
  }
  visit(before,after,[]); return changes;
}

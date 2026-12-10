import { canonical, copy, projectError } from './project.mjs';
import { modelRelationships } from './project-model.mjs';
const absent = Symbol('absent');
const same = (a,b) => a === absent || b === absent ? a === b : canonical(a) === canonical(b);
const object = v => v && v !== absent && typeof v === 'object' && !Array.isArray(v);
const idList = v => Array.isArray(v) && v.every(x => object(x) && typeof x.id === 'string');
const pointer = parts => '/' + parts.map(x => x.replaceAll('~','~0').replaceAll('/','~1')).join('/');

const sameOrder = (a, b) => a.length === b.length && a.every((id, i) => id === b[i]);

// Each side orders the records it retained. Use that order directly when the
// other side agrees or preserved the base order and all survivors are covered.
function mergeOrder(ids, base, target, source) {
  const complete = order => order.length === ids.length && new Set(order).size === ids.length;
  if ((sameOrder(target, source) || sameOrder(base, source)) && complete(target)) return target;
  if (sameOrder(base, target) && complete(source)) return source;

  // For concurrent sequence edits, reconcile each pair against the base.
  const positions = [base, target, source].map(order => new Map(order.map((id, i) => [id, i])));
  const edges = new Map(ids.map(id => [id, []])), incoming = new Map(ids.map(id => [id, 0]));
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const x = ids[i], y = ids[j];
      const [b, t, s] = positions.map(index => index.has(x) && index.has(y) ? index.get(x) < index.get(y) : undefined);
      let before;
      if (t === undefined) before = s;
      else if (s === undefined || s === t) before = t;
      else if (b === undefined) return null;
      else before = t === b ? s : t;
      if (before === undefined) continue;
      const [from, to] = before ? [x, y] : [y, x];
      edges.get(from).push(to);
      incoming.set(to, incoming.get(to) + 1);
    }
  }
  const order = ids.filter(id => incoming.get(id) === 0);
  for (let i = 0; i < order.length; i++) {
    for (const next of edges.get(order[i])) {
      incoming.set(next, incoming.get(next) - 1);
      if (incoming.get(next) === 0) order.push(next);
    }
  }
  return order.length === ids.length ? order : null;
}

export function mergeProjectStates(base, target, source, resolutions = {}, {checkRelationships = true} = {}) {
  const conflicts = [], used = new Set();
  function merge(b,t,s,path) {
    // Version 1 permits omitting empty record tables. Two branches can add their
    // first records independently even when the imported ancestor omitted them.
    if (b===absent && path.length===1 && path[0]==='records' && base.model && object(t) && object(s)) b={};
    if (b===absent && path.length===2 && path[0]==='records' && base.model && idList(t) && idList(s)) b=[];
    if (same(t,s)) return t;
    if (same(b,t)) return s;
    if (same(b,s)) return t;
    if (object(b) && object(t) && object(s)) {
      const result = {};
      for (const key of [...new Set([...Object.keys(b),...Object.keys(t),...Object.keys(s)])].sort()) {
        const child = merge(Object.hasOwn(b,key)?b[key]:absent,Object.hasOwn(t,key)?t[key]:absent,Object.hasOwn(s,key)?s[key]:absent,[...path,key]);
        if (child !== absent) result[key] = child;
      }
      return result;
    }
    if (idList(b) && idList(t) && idList(s)) {
      const lists = [b, t, s];
      const maps = lists.map(rows => new Map(rows.map(row => [row.id, row])));
      const merged = new Map();
      for (const id of new Set([...maps[1].keys(), ...maps[2].keys()])) {
        const row = merge(...maps.map(index => index.get(id) ?? absent), [...path, '@' + id]);
        if (row !== absent) merged.set(id, row);
      }
      const ids = [...merged.keys()];
      const orders = lists.map(rows => rows.map(row => row.id).filter(id => merged.has(id)));
      let order = mergeOrder(ids, ...orders);
      if (order === null) {
        order = conflict(...orders, [...path, '$order'], 'ordering');
        // Choosing one side's order retains independent additions from the other.
        if (!Array.isArray(order) || order.some(id => !merged.has(id)) || new Set(order).size !== order.length) {
          throw projectError(400, 'invalid_resolution', 'Order resolution must contain unique surviving record IDs.');
        }
        const chosen = new Set(order);
        order = [...order, ...ids.filter(id => !chosen.has(id))];
      }
      return order.map(id => merged.get(id));
    }
    return conflict(b,t,s,path);
  }
  function conflict(b,t,s,path,kind) {
    const id = pointer(path), resolution = Object.hasOwn(resolutions,id) ? resolutions[id] : null;
    if (resolution) {
      used.add(id);
      if (resolution.choice === 'base') return b;
      if (resolution.choice === 'target') return t;
      if (resolution.choice === 'source') return s;
      if (resolution.choice === 'value' && Object.hasOwn(resolution,'value')) return copy(resolution.value);
      if (resolution.choice === 'delete') return absent;
      throw projectError(400,'invalid_resolution','Choose base, target, source, value, or delete.',{path:id});
    }
    conflicts.push({id,path:id,entityId:[...path].reverse().find(x=>x.startsWith('@'))?.slice(1)??null,
      kind:kind??(b===absent?'add/add':t===absent||s===absent?'edit/delete':'value'),
      base:b===absent?null:copy(b),target:t===absent?null:copy(t),source:s===absent?null:copy(s),
      present:{base:b!==absent,target:t!==absent,source:s!==absent},choices:['base','target','source','value','delete']});
    return t;
  }
  // A structural merge may combine individually valid branches into a broken
  // relationship. Present connected records together so choosing either side
  // can restore, remove, or reconcile both endpoints atomically.
  const candidate = copy(merge(base,target,source,[]));
  if (candidate.model && checkRelationships) {
    const groups = [];
    for (const issue of modelRelationships(candidate.model,candidate.records,candidate.design,candidate.catalog)) {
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
  function visit(a,b,path) {
    if (same(a,b)) return;
    if (object(a)&&object(b)) {
      for(const key of [...new Set([...Object.keys(a),...Object.keys(b)])].sort()) visit(Object.hasOwn(a,key)?a[key]:absent,Object.hasOwn(b,key)?b[key]:absent,[...path,key]);
    } else if (idList(a)&&idList(b)) {
      const before = a.map(row => row.id), after = b.map(row => row.id);
      if (!sameOrder(before, after)) changes.push({path:pointer([...path,'$order']),before,after,present:{before:true,after:true}});
      const am=new Map(a.map(x=>[x.id,x])),bm=new Map(b.map(x=>[x.id,x]));
      for(const id of [...new Set([...am.keys(),...bm.keys()])].sort()) visit(am.has(id)?am.get(id):absent,bm.has(id)?bm.get(id):absent,[...path,'@'+id]);
    } else changes.push({path:pointer(path),before:a===absent?null:copy(a),after:b===absent?null:copy(b),present:{before:a!==absent,after:b!==absent}});
  }
  visit(before,after,[]); return changes;
}

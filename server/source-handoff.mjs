// A deferred whole-house preview and its strict successor may run in separate
// workers. Pass only the guest's raw JSON across that boundary, never prepared
// geometry, analysis, warnings or a validation decision.
import {createHash} from 'node:crypto';
import {deserialize,serialize} from 'node:v8';
import {parseAst} from 'vite';
import {sourceOid,readSourceText} from './source-paths.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const digest=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const limit=64*1024*1024;
const attempt=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

// Private to the compute server. A strict job takes ownership of the buffer
// once, so a concurrent job or an expired entry always falls back to a build.
export function createSourceHandoffs() {
  const entries=new Map();
  return {open({repositoryId,cacheOwner,commit,state,workingCopyId,draftVersion,continuationId,
    draftPreview=false,deferValidation=false,skipHandoff=false,draftRoomId,draftDetail,cleanBuild=false,
    incrementalPolicy,runtimeDigest,inputs}) {
    // A current coordinator can rule out any consumer. Omission preserves
    // deterministic handoffs for older coordinators without attempt IDs.
    if(skipHandoff!==false) return;
    // Only the coordinator can pair the two phases of a particular attempt.
    // Older coordinators can still transfer deterministic edits by input.
    const paired=continuationId!==undefined;
    if(paired && (!workingCopyId || typeof continuationId!=='string' || !attempt.test(continuationId))) return;
    if(cleanBuild!==false || draftRoomId!==undefined || draftDetail!==undefined ||
        typeof draftPreview!=='boolean' || draftPreview!==deferValidation ||
        !digest(cacheOwner) || !digest(runtimeDigest) || !sourceOid(commit) || !state?.model ||
        typeof repositoryId!=='string' || !repositoryId ||
        (workingCopyId===undefined)!==(draftVersion===undefined) ||
        (workingCopyId!==undefined && (typeof workingCopyId!=='string' || !workingCopyId)) ||
        (draftVersion!==undefined && (!Number.isSafeInteger(draftVersion) || draftVersion<0))) return;
    if(!inputs && (state.importProvenance?.sourceBindings || state.model.meshes?.length ||
        state.design?.instances?.length || Object.keys(state.catalog?.assets??{}).length)) return;
    const now=Date.now();
    for(const [id,item] of entries) if(item.expires<=now) entries.delete(id);
    if(!draftPreview && !entries.size) return;
    // The state is the exact ordered JSON seen by a builder. Keep the policy,
    // verified source and inventory in the key even across identical drafts.
    let key;
    try {
      key=hash(JSON.stringify([repositoryId,cacheOwner,workingCopyId,draftVersion,continuationId,runtimeDigest,
        incrementalPolicy,commit,[...(inputs??[])].sort(),state]));
    } catch {return;}
    if(draftPreview) return {snapshot:{capture:true,paired},save(snapshot) {
      if(!(snapshot?.bytes instanceof Uint8Array) || snapshot.bytes.buffer.byteLength>limit ||
          !snapshot.bytes.length || !digest(snapshot.digest)) return;
      entries.delete(key);
      let total=snapshot.bytes.byteLength;
      for(const item of entries.values()) total+=item.snapshot.bytes.byteLength;
      while(entries.size>=4 || total>limit) {
        const oldest=entries.keys().next().value;
        total-=entries.get(oldest).snapshot.bytes.byteLength;
        entries.delete(oldest);
      }
      entries.set(key,{snapshot,expires:Date.now()+2*60_000});
    }};
    const item=entries.get(key);
    entries.delete(key);
    if(item) return {snapshot:{...item.snapshot,paired}};
  }};
}

// Without an attempt ID, shared QuickJS can only pass deterministic direct
// edits. This also guards vertex compaction even for paired requests.
const expressions=new Set(['Property',
  'BlockStatement','ExpressionStatement','AssignmentExpression','MemberExpression','Identifier','Literal',
  'BinaryExpression','LogicalExpression','UnaryExpression','ConditionalExpression','ChainExpression',
  'ArrayExpression','ObjectExpression','ReturnStatement','IfStatement']);
const argumentsForPart=new Set(['document','roomId','furniture','partId','state','option','withLevelShell']);
const reserved=new Set(['prototype','constructor','__proto__','then','toJSON','valueOf','toString']);
const maxSourceBytes=256*1024;
function incrementalDeclaration(statement) {
  const node=statement.declaration;
  if(statement.type!=='ExportNamedDeclaration' || node?.type!=='VariableDeclaration' ||
      node.kind!=='const' || node.declarations.length!==1) return false;
  const [{id,init}]=node.declarations;
  return id.type==='Identifier' && id.name==='turnkeyIncremental' &&
    init?.type==='Literal' && init.value==='retained-document-v1';
}
function directEdit(text,isolated=false) {
  const {body}=parseAst(text);
  // Only the isolated planner has already verified this opt-in declaration.
  const entries=isolated ? body.filter(node=>!incrementalDeclaration(node)) : body;
  const [entry]=entries,fn=entry?.declaration;
  if(entries.length!==1 || entry.type!=='ExportNamedDeclaration' || fn?.type!=='FunctionDeclaration' ||
      fn.id.name!=='editRetainedPart' || fn.async || fn.generator || fn.params.length!==1 ||
      fn.params[0].type!=='ObjectPattern') return false;
  const names=new Set();
  for(const prop of fn.params[0].properties) {
    if(!prop.shorthand || prop.value.type!=='Identifier') return false;
    // The generated starter takes THREE even if it only edits JSON.
    if(prop.key.name==='THREE') continue;
    if(!argumentsForPart.has(prop.key.name)) return false;
    names.add(prop.key.name);
  }
  function valid(node) {
    if(!node?.type) return true;
    if(!expressions.has(node.type)) return false;
    if(node.type==='Identifier') return names.has(node.name);
    if(node.type==='MemberExpression') return valid(node.object) && (node.computed ?
      node.property.type==='Literal' && Number.isSafeInteger(node.property.value) : !reserved.has(node.property.name));
    if(node.type==='Property') return node.kind==='init' && !node.computed &&
      !reserved.has(node.key.name??node.key.value) && valid(node.value);
    return Object.values(node).every(value=>Array.isArray(value)?value.every(valid):valid(value));
  }
  if(!valid(fn.body)) return;
  // QuickJS still executes the full module. For an edit consisting only
  // of literal material assignments followed by "return document", no
  // statement observes the vertex buffers, even through a local alias.
  const statements=fn.body.body,last=statements.at(-1);
  const paint=names.size===1 && names.has('document') && statements.length>1 &&
    last.type==='ReturnStatement' && last.argument?.name==='document' &&
    statements.slice(0,-1).every(({expression:e})=>{
      const target=e?.left,row=target?.object,collection=row?.object;
      return e?.type==='AssignmentExpression' && e.operator==='=' && e.right.type==='Literal' &&
        ['number','string','boolean'].includes(typeof e.right.value) &&
        target.type==='MemberExpression' && !target.computed && row.type==='MemberExpression' && row.computed &&
        collection.type==='MemberExpression' && !collection.computed && collection.property.name==='materials' &&
        collection.object.name==='document';
    });
  return {paint};
}

export function sharedBuilderPlan(jobs,read,imports={}) {
  try {
    const paths=new Map(),paintPaths=new Set();
    let remaining=maxSourceBytes;
    for(const {path,retained} of jobs) {
      if(!retained || Object.hasOwn(imports,'project/'+path)) return;
      if(paths.has(path)) continue;
      const bytes=read(path);
      remaining-=bytes.byteLength;
      const edit=remaining>=0 && directEdit(readSourceText(bytes));
      if(!edit) return;
      if(edit.paint) paintPaths.add(path);
      paths.set(path,hash(bytes));
    }
    const key=hash(JSON.stringify([[...paths],jobs.map(({path,roomId,retained:{id,kind,scopeRoomId}})=>[path,roomId,id,kind,scopeRoomId])]));
    return {key,paint:paintPaths.size>0,paintPaths};
  } catch {return;}
}

function isolatedPaint(path,read) {
  try {
    const bytes=read(path);
    return bytes.byteLength<=maxSourceBytes && directEdit(readSourceText(bytes),true)?.paint;
  } catch {return false;}
}

// Keep bulk vertex data on the host. The placeholder preserves key order.
// Make a separate JSON copy per result just as a full VM round trip does.
export function materialTransfer(jobs,{paintPaths,isolatedRead}={}) {
  const original=new Map();
  const compact=jobs.map((job,i)=>{
    // QuickJS parses a distinct document per job. Other direct editors
    // can still read or change their own geometry in this same invocation.
    if(!job.retained || paintPaths && !paintPaths.has(job.path)) return job;
    const doc=job.retained.document;
    if(!doc?.object || doc.isObject3D || !Array.isArray(doc.materials) || !Array.isArray(doc.geometries) ||
        !doc.geometries.every(row=>row?.type==='BufferGeometry') || !doc.geometries.some(row=>{
          const positions=row.data?.attributes?.position?.array;
          return Array.isArray(positions) && positions.length>=4096;
        })) return job;
    // Reinspect only large isolated misses. Their cache contract alone
    // does not prove that the builder leaves geometry untouched.
    if(isolatedRead && !isolatedPaint(job.path,isolatedRead)) return job;
    original.set(i,doc.geometries);
    return {...job,retained:{...job.retained,document:{...doc,geometries:null}}};
  });
  if(!original.size) return;
  return {jobs:compact,indices:[...original.keys()],restore(docs) {
    for(const [i,values] of original) docs[i].geometries=JSON.parse(JSON.stringify(values));
    return docs;
  }};
}

export function openBuilderHandoff(snapshot) {
  if(!snapshot) return;
  let results=new Map(),remaining=limit;
  if(!snapshot.capture) {
    try {
      if(snapshot.bytes.byteLength>limit || hash(snapshot.bytes)!==snapshot.digest) return;
      results=deserialize(snapshot.bytes);
      if(!(results instanceof Map)) return;
    } catch {return;}
  }
  return {
    // The source commit, state and inventory are pinned by open(). A paired
    // review validates this exact execution, including shared module state
    // and random values. Never split or reorder one VM's array of results.
    sharedKey(jobs) {
      if(!snapshot.paired) return;
      return 'shared:'+hash(JSON.stringify(jobs.map(({path,method,assetId,roomId,retained})=>
        [path,method,assetId,roomId,retained?.kind,retained?.id,retained?.scopeRoomId])));
    },
    discard() {
      results.clear();
      remaining=limit;
    },
    read(key,count) {
      if(snapshot.capture || !key || !results.has(key)) return;
      try {
        const documents=JSON.parse(results.get(key).toString('utf8'));
        results.delete(key);
        if(Array.isArray(documents) && documents.length===count) return documents;
      } catch {}
    },
    capture(key,text) {
      if(!snapshot.capture || !key || results.size>=128 || text.length>remaining) return;
      // A mostly numeric JSON string may occupy two bytes per character
      // in V8. Budget the actual UTF-8 payload and leave room for map framing
      // so one large group cannot crowd out already captured entries.
      if(!text.isWellFormed()) return;
      const size=Buffer.byteLength(text)+Buffer.byteLength(key)+32;
      if(size>remaining) return;
      remaining-=size;
      results.set(key,Buffer.from(text));
    },
    finish() {
      if(!snapshot.capture || !results.size) return;
      try {
        const bytes=serialize(results);
        if(bytes.buffer.byteLength<=limit) return {bytes,digest:hash(bytes)};
      } catch {}
    }
  };
}

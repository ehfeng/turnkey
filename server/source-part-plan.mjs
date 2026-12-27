// Eligibility for isolated source builders. A declaration is a
// contract, not a proof of purity. The runtime must still isolate each unit,
// restrict reads to its graph and expose only the keyed builder arguments.
import {createHash} from 'node:crypto';
import {posix} from 'node:path';
import {parseAst} from 'vite';
import {toolkit} from './authoring-retained.mjs';
import {sourcePath,readSourceText} from './source-paths.mjs';

const retainedVersion='retained-document-v1';
const geometryVersion='geometry-v1';
const digest=/^[a-f0-9]{64}$/;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const hashData=data=>hash(JSON.stringify(data));
const parameters=new Set(['THREE','document','furniture','roomId','option','partId','withLevelShell']);
const forbidden=new Set(['state','arguments','globalThis','global','window','self','process','console','require',
  'eval','Function','constructor','prototype','__proto__','Reflect','Proxy','WebAssembly','Date','performance',
  'random','randomUUID','getRandomValues','crypto','generateUUID','randFloat','randFloatSpread','randInt','seededRandom',
  'Promise','setTimeout','setInterval','queueMicrotask','fetch','WeakRef','FinalizationRegistry','Intl','Atomics']);

function check(condition) {
  if(!condition) throw Error('Use the full source build.');
}

const mutators=new Set(['push','pop','shift','unshift','splice','sort','reverse','fill','copyWithin','set','add','delete','clear']);
function localTarget(target,bindings) {
  while(target?.type==='MemberExpression') target=target.object;
  check(target?.type==='Identifier' && !bindings.has(target.name));
}

// A retained builder can allocate a resource ID in the isolated Three.js
// runtime. Each part has a seeded sequence and stableDocument rewrites
// document-owned UUIDs and references. Do not allow general random calls.
function resourceId(node) {
  if(node.type!=='Property' || node.kind!=='init' || node.computed ||
     node.key.type!=='Identifier' || node.key.name!=='uuid') return false;
  const call=node.value,method=call.callee;
  if(call.type!=='CallExpression'||call.arguments.length || method.type!=='MemberExpression' ||
     method.computed || method.property.name!=='generateUUID') return false;
  const utils=method.object;
  return utils.type==='MemberExpression' && !utils.computed && utils.property.name==='MathUtils' &&
    utils.object.type==='Identifier' && utils.object.name==='THREE';
}

// A retained material palette can freeze its own flat literal at module
// load. Never freeze a reference (it could be an import), invoke project
// code to compute a field or retain a mutable child in a shallow freeze.
function frozenLiteral(call) {
  if(call?.type!=='CallExpression' || call.arguments.length!==1) return false;
  const method=call.callee;
  if(method.type!=='MemberExpression' || method.computed || method.property.name!=='freeze' ||
      method.object.type!=='Identifier' || method.object.name!=='Object') return false;
  const scalar=value=>value?.type==='Literal' ? !value.regex && (value.value===null ||
    ['number','string','boolean'].includes(typeof value.value)) : value?.type==='UnaryExpression' &&
    value.operator==='-' && value.argument.type==='Literal' && typeof value.argument.value==='number';
  const [value]=call.arguments;
  if(value.type==='ArrayExpression') return value.elements.every(scalar);
  return value.type==='ObjectExpression' && value.properties.every(p=>p.type==='Property' &&
    p.kind==='init' && !p.computed && (p.key.name??p.key.value)!=='__proto__' && scalar(p.value));
}

function visit(node,bindings,checks,initializing=true) {
  if(!node || typeof node!=='object') return;
  if(!initializing && checks.retained && resourceId(node)) {
    checks.math=false;
    return;
  }
  check((!node.async || node===checks.asyncEntry) && !node.generator && !['ImportExpression','MetaProperty','ThisExpression','AwaitExpression',
    'WithStatement','TaggedTemplateExpression'].includes(node.type));
  if(['FunctionDeclaration','FunctionExpression','ArrowFunctionExpression'].includes(node.type)) initializing=false;
  if(initializing) check(!['CallExpression','NewExpression','AssignmentExpression','UpdateExpression'].includes(node.type) ||
    checks.frozen.has(node));
  if(node.type==='Identifier') check(!forbidden.has(node.name));
  // An inexpensive rejection for geometry builders. The runtime also
  // guards indirect namespace access through aliases and helper functions.
  if(node.type==='MemberExpression' && node.object?.name==='THREE' &&
      (node.computed || !['Matrix4','Vector3','DoubleSide'].includes(node.property.name))) checks.math=false;
  if(node.type==='AssignmentExpression') localTarget(node.left,bindings);
  if(node.type==='UpdateExpression' || node.operator==='delete') localTarget(node.argument,bindings);
  if(node.type==='CallExpression' && node.callee.type==='MemberExpression') {
    const {object,property}=node.callee;
    const method=property.name??property.value;
    if(mutators.has(method)) localTarget(object,bindings);
    if(object.name==='Object' && ['assign','defineProperty','defineProperties','setPrototypeOf'].includes(method))
      localTarget(node.arguments[0],bindings);
  }
  if(node.type==='MemberExpression' && node.computed) {
    const key=node.property;
    check(key.type!=='Literal' || !forbidden.has(key.value));
    check(key.type!=='TemplateLiteral');
    if(key.type==='BinaryExpression' && key.operator==='+') {
      check(typeof key.left.value==='number' || typeof key.right.value==='number');
    }
  }
  for(const value of Object.values(node)) {
    if(Array.isArray(value)) value.forEach(child=>visit(child,bindings,checks,initializing));
    else if(value?.type) visit(value,bindings,checks,initializing);
  }
}

function inspectModule(text,entry,checks,method,version) {
  const tree=parseAst(text);
  const bindings=new Set(['THREE','Math','Array','Number','String','JSON','Symbol']);
  const imports=[];
  const frozen=new Set();
  let declared=false,builder=false;
  for(const statement of tree.body) {
    if(statement.source) imports.push(statement.source.value);
    const exported=statement.type==='ExportNamedDeclaration';
    if(exported && !statement.declaration) continue;
    const node=exported || statement.type==='ExportDefaultDeclaration' ? statement.declaration : statement;
    if(node.type==='ImportDeclaration' || node.type==='ExportAllDeclaration') {
      for(const specifier of node.specifiers??[]) bindings.add(specifier.local.name);
      continue;
    }
    if(node.type==='FunctionDeclaration') {
      if(node.id) bindings.add(node.id.name);
      if(entry && exported && node.id?.name===method) {
        // Starter assets have an async signature. The walk still rejects
        // await, dynamic imports and other asynchronous dependencies.
        if(method==='buildAsset') checks.asyncEntry=node;
        const [arg]=node.params;
        check(node.params.length===1 && arg.type==='ObjectPattern' && arg.properties.every(p=>
          p.type==='Property' && !p.computed && parameters.has(p.key.name) &&
          (p.value.type==='Identifier' || (method==='buildRoom' && p.value.type==='AssignmentPattern' &&
            p.value.left.type==='Identifier' && p.value.right.type==='Literal'))));
        builder=true;
      }
      continue;
    }
    check(node.type==='VariableDeclaration' && node.kind==='const');
    for(const item of node.declarations) {
      check(item.id.type==='Identifier');
      bindings.add(item.id.name);
      if(checks.retained && frozenLiteral(item.init)) frozen.add(item.init);
      if(exported && item.id.name==='turnkeyIncremental') {
        check(item.init?.type==='Literal' && item.init.value===version);
        declared=true;
      }
    }
  }
  check(!entry || builder);
  check(!frozen.size || !bindings.has('Object'));
  bindings.add('Object');
  checks.frozen=frozen;
  visit(tree,bindings,checks);
  return {imports,declared};
}

// Match the QuickJS normalizer's precedence. Add-ons and unknown bare
// specifiers stay on the full path until their dependencies are supported.
function resolveModule(path,name,imports) {
  // The runtime's furniture library imports frame using this relative name.
  if(name==='turnkey/furniture') check(!Object.hasOwn(imports,'./frame.mjs'));
  if(toolkit.has(name)) return null;
  check(!name.startsWith('three/addons/'));
  if(Object.hasOwn(imports,name)) return sourcePath(imports[name]);
  check(name.startsWith('./') || name.startsWith('../'));
  const resolved=posix.normalize(posix.join(posix.dirname('project/'+path),name));
  check(resolved.startsWith('project/'));
  return sourcePath(resolved.slice(8));
}

function inspectUnit({job,inputs=[],imports={},read},version) {
  try {
    const entry=sourcePath(job.path);
    check(!Object.hasOwn(imports,'project/'+entry));
    const retained=version===retainedVersion;
    const modules=new Map(),moduleSizes=[],queue=[entry],checks={math:retained,retained};
    let declared=false,total=0;
    function bytesFor(path) {
      const bytes=read(path);
      check(bytes instanceof Uint8Array);
      total+=bytes.byteLength;
      check(total<=32*1024*1024);
      return bytes;
    }
    while(queue.length) {
      const path=queue.pop();
      if(modules.has(path)) continue;
      const bytes=bytesFor(path),text=readSourceText(bytes);
      moduleSizes.push([path,bytes.byteLength]);
      check(text!==null);
      const edges=[];
      if(path.endsWith('.json')) {
        check(path!==entry);
        JSON.parse(text);
      } else {
        // Skip parsing ordinary builders that have no opt-in.
        if(path===entry && version===geometryVersion && !text.includes('turnkeyIncremental')) return null;
        const info=inspectModule(text,path===entry,checks,job.method,version);
        if(path===entry) declared=info.declared;
        for(const name of info.imports) {
          const target=resolveModule(path,name,imports);
          edges.push([name,target]);
          if(target) queue.push(target);
          else checks.math=false; // Built-in imports always get the complete namespace.
        }
      }
      modules.set(path,[hash(bytes),edges]);
    }
    const allowedPaths=[...modules.keys()].sort();
    const extras=[...new Set(inputs.map(path=>sourcePath(path)))].sort().map(path=>
      [path,modules.get(path)?.[0]??hash(bytesFor(path))]);
    const sourceDigest=hashData([version,entry,allowedPaths.map(path=>[path,...modules.get(path)]),extras]);
    return {sourceDigest,allowedPaths,moduleSizes,declared,math:checks.math};
  } catch {return null;}
}

// Operators can audit this closure and bind only its digest to one
// project's trusted retained builder configuration.
export function inspectRetainedUnit(options) {
  return options.job?.method==='editRetainedPart' ? inspectUnit(options,retainedVersion) : null;
}

// Ordinary builders have no captured input. The exact serialized job is
// what QuickJS sees, including the manifest option and parsed furniture.
// The model, placements and records remain outside the isolated runtime.
export function planGeometryUnit(options) {
  const {job,runtimeDigest}=options;
  if(job?.retained || !['buildRoom','buildAsset'].includes(job?.method) ||
      typeof runtimeDigest!=='string' || !digest.test(runtimeDigest)) return null;
  const graph=inspectUnit(options,geometryVersion);
  if(!graph?.declared) return null;
  const {allowedPaths,moduleSizes,sourceDigest}=graph;
  const key=hashData([geometryVersion,runtimeDigest,sourceDigest,job]);
  return {key,allowedPaths,moduleSizes,sourceDigest};
}

export function planRetainedUnit(options) {
  const {job,assetDigest,runtimeDigest,policy,modelDependencies,assetDependencies}=options;
  const retained=job?.retained;
  if(!retained || !['mesh','asset'].includes(retained.kind) || typeof retained.id!=='string' || !retained.id ||
      typeof assetDigest!=='string' || !digest.test(assetDigest) || typeof runtimeDigest!=='string' || !digest.test(runtimeDigest)) return null;
  const graph=inspectRetainedUnit(options);
  if(!graph) return null;
  const {sourceDigest,allowedPaths,moduleSizes,declared}=graph;
  if(!declared && !(policy instanceof Set ? policy.has(sourceDigest) : Array.isArray(policy) && policy.includes(sourceDigest))) return null;
  // The caller verified assetDigest against the bytes used for document.
  // Preserve JSON key order because builders can observe enumeration order.
  // Destructuring document would materialize a deferred input even on a hit.
  const identity=Object.fromEntries(Object.keys(retained).filter(key=>key!=='document').map(key=>[key,retained[key]]));
  const key=hashData([retainedVersion,runtimeDigest,sourceDigest,assetDigest,{...job,retained:identity},modelDependencies,assetDependencies]);
  return {key,allowedPaths,moduleSizes,sourceDigest,math:graph.math};
}

// Preview-only eligibility for isolated retained builders. A declaration is a
// contract, not a proof of purity. The runtime must still isolate each unit,
// restrict reads to its graph and expose only the keyed builder arguments.
import {createHash} from 'node:crypto';
import {posix} from 'node:path';
import {parseAst} from 'vite';
import {sourcePath,readSourceText} from './source-paths.mjs';

const version='retained-document-v1';
const digest=/^[a-f0-9]{64}$/;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const hashData=data=>hash(JSON.stringify(data));
const toolkit=new Set(['three','turnkey/frame','turnkey/doors','turnkey/surface-finish','turnkey/furniture','turnkey/renderer-resources']);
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

function visit(node,bindings,math,initializing=true) {
  if(!node || typeof node!=='object') return;
  check(!node.async && !node.generator && !['ImportExpression','MetaProperty','ThisExpression','AwaitExpression',
    'WithStatement','TaggedTemplateExpression'].includes(node.type));
  if(['FunctionDeclaration','FunctionExpression','ArrowFunctionExpression'].includes(node.type)) initializing=false;
  if(initializing) check(!['CallExpression','NewExpression','AssignmentExpression','UpdateExpression'].includes(node.type));
  if(node.type==='Identifier') check(!forbidden.has(node.name));
  // An inexpensive rejection for geometry builders. The runtime also
  // guards indirect namespace access through aliases and helper functions.
  if(node.type==='MemberExpression' && node.object?.name==='THREE' &&
      (node.computed || !['Matrix4','Vector3','DoubleSide'].includes(node.property.name))) math.enabled=false;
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
    if(Array.isArray(value)) value.forEach(child=>visit(child,bindings,math,initializing));
    else if(value?.type) visit(value,bindings,math,initializing);
  }
}

function inspectModule(text,entry,math) {
  const tree=parseAst(text);
  const bindings=new Set(['THREE','Math','Object','Array','Number','String','JSON','Symbol']);
  const imports=[];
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
      if(entry && exported && node.id?.name==='editRetainedPart') {
        const [arg]=node.params;
        check(node.params.length===1 && arg.type==='ObjectPattern' && arg.properties.every(p=>
          p.type==='Property' && !p.computed && p.value.type==='Identifier' && parameters.has(p.key.name)));
        builder=true;
      }
      continue;
    }
    check(node.type==='VariableDeclaration' && node.kind==='const');
    for(const item of node.declarations) {
      check(item.id.type==='Identifier');
      bindings.add(item.id.name);
      if(exported && item.id.name==='turnkeyIncremental') {
        check(item.init?.type==='Literal' && item.init.value===version);
        declared=true;
      }
    }
  }
  check(!entry || builder);
  visit(tree,bindings,math);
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

// Inspection never grants permission. Operators can audit this closure and
// bind only its digest to one project's trusted runtime configuration.
export function inspectRetainedUnit({job,inputs=[],imports={},read}) {
  try {
    const entry=sourcePath(job.path);
    check(job.method==='editRetainedPart' && !Object.hasOwn(imports,'project/'+entry));
    const modules=new Map(),moduleSizes=[],queue=[entry],math={enabled:true};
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
        const info=inspectModule(text,path===entry,math);
        if(path===entry) declared=info.declared;
        for(const name of info.imports) {
          const target=resolveModule(path,name,imports);
          edges.push([name,target]);
          if(target) queue.push(target);
          else math.enabled=false; // Built-in imports always get the complete namespace.
        }
      }
      modules.set(path,[hash(bytes),edges]);
    }
    const allowedPaths=[...modules.keys()].sort();
    const extras=[...new Set(inputs.map(path=>sourcePath(path)))].sort().map(path=>
      [path,modules.get(path)?.[0]??hash(bytesFor(path))]);
    const sourceDigest=hashData([version,entry,allowedPaths.map(path=>[path,...modules.get(path)]),extras]);
    return {sourceDigest,allowedPaths,moduleSizes,declared,math:math.enabled};
  } catch {return null;}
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
  const key=hashData([version,runtimeDigest,sourceDigest,assetDigest,{...job,retained:identity},modelDependencies,assetDependencies]);
  return {key,allowedPaths,moduleSizes,sourceDigest,math:graph.math};
}

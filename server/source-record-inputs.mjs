import {equal} from '../shared/project.mjs';
import {dependencies} from './authoring-retained.mjs';
import {sourceEntries} from './authoring-scene.mjs';

// Only prove independence for direct exports with explicit inputs. A rest
// argument, re-export, dynamic key, escape to a helper, or indirect call
// involving the state must fall back to the normal compiler.
function independent(tree,method,state,previousRecords) {
  let builder;
  for (const node of tree.body) {
    if (node.type!=='ExportNamedDeclaration') continue;
    const decl=node.declaration;
    if (decl?.type==='FunctionDeclaration' && decl.id.name===method) builder=decl;
    if (decl?.kind==='const') {
      const value=decl.declarations.find(d=>d.id.name===method)?.init;
      if (['FunctionExpression','ArrowFunctionExpression'].includes(value?.type)) builder=value;
    }
  }
  if (!builder || builder.params.length>1) return false;
  const [arg]=builder.params;
  let binding;
  if (arg) {
    if (arg.type!=='ObjectPattern') return false;
    for (const prop of arg.properties) {
      if (prop.type!=='Property' || prop.computed) return false;
      // Parameter defaults are skipped by safe() below. A literal such as
      // the room template's empty option cannot read state or arguments.
      let target=prop.value;
      if (target.type==='AssignmentPattern' && target.right.type==='Literal') target=target.left;
      if (target.type!=='Identifier') return false;
      if ((prop.key.name??prop.key.value)==='state') {
        if (binding) return false;
        binding=target.name;
      }
    }
  }
  function unchanged(path) {
    const [field,...keys]=path;
    if (!Object.hasOwn(state,field)) return false;
    if (field!=='records') return true;
    let before=previousRecords, after=state.records;
    for (const key of keys) {
      if (before==null || after==null || !Object.hasOwn(before,key) || !Object.hasOwn(after,key)) break;
      before=before[key];
      after=after[key];
    }
    return before!==undefined && equal(before,after);
  }
  function safe(node,path=[]) {
    if (!node?.type) return true;
    if (node.type==='Identifier') {
      // A reference to the function name could replace its live export.
      if ((node.name===method && builder.type==='FunctionDeclaration' && node!==builder.id) || ['arguments','eval'].includes(node.name)) return false;
      return node.name!==binding || unchanged(path);
    }
    if (node===arg) return true;
    if (node.type==='MemberExpression') {
      const key=node.computed ? node.property.value : node.property.name;
      const known=typeof key==='string' || typeof key==='number';
      return safe(node.object,known?[key,...path]:[]) && (!node.computed || safe(node.property));
    }
    return Object.values(node).every(child=>Array.isArray(child) ? child.every(item=>safe(item)) : safe(child));
  }
  return safe(tree);
}

// QuickJS initializes imported modules before it parses the state. Even
// a builder without a state parameter can see the records if a dependency
// installs a custom JSON parser. Only accept inert module initialization.
function inert(node) {
  if (!node) return true;
  switch (node.type) {
    case 'ExportDefaultDeclaration':
    case 'ExportNamedDeclaration': return inert(node.declaration);
    // Keep the Set constructor below bound to the built-in.
    case 'ImportDeclaration': return node.specifiers.every(s=>s.local.name!=='Set');
    case 'FunctionDeclaration': return node.id?.name!=='Set';
    case 'VariableDeclaration': return node.declarations.every(d=>d.id.type==='Identifier' && d.id.name!=='Set' && inert(d.init));
    case 'ObjectExpression': return node.properties.every(p=>p.kind==='init' && !p.computed &&
      !['__proto__','valueOf','toString'].includes(p.key.name??p.key.value) && inert(p.value));
    case 'ArrayExpression': return node.elements.every(inert);
    case 'BinaryExpression': return inert(node.left) && inert(node.right);
    case 'MemberExpression': return inert(node.object) && (!node.computed || node.property.type==='Literal');
    case 'NewExpression': return node.callee.name==='Set' && node.arguments.length===1 &&
      node.arguments[0].type==='ArrayExpression' && inert(node.arguments[0]);
    case 'CallExpression': {
      const {callee,arguments:[fn]}=node;
      return callee.type==='MemberExpression' && !callee.computed && callee.property.name==='map' &&
        callee.object.type==='ArrayExpression' && inert(callee.object) && node.arguments.length===1 &&
        fn.type==='ArrowFunctionExpression' && fn.params.every(p=>p.type==='Identifier') && inert(fn.body);
    }
    case 'UnaryExpression': return ['+','-','!'].includes(node.operator) && inert(node.argument);
    default: return ['ExportAllDeclaration','ArrowFunctionExpression',
      'FunctionExpression','Literal','Identifier','EmptyStatement'].includes(node.type);
  }
}

export async function recordsIndependent({state,previousRecords,read,changedPathsSince}) {
  // Retained job selection already walks imports. Share that graph here,
  // and keep ordinary room discovery from reading the same Git blob twice.
  const graphs=new Map(),files=new Map();
  function readOnce(path) {
    if (!files.has(path)) files.set(path,read(path));
    return files.get(path);
  }
  readOnce.prefetch=read.prefetch;
  const {manifest,jobs}=await sourceEntries({state,read:readOnce,changedPathsSince,graphs});
  const {imports={},runtime='quickjs'}=manifest;
  const checked=new Set();
  for (const {path,method} of jobs) {
    // Resolve the same entry as the driver. Browser URL aliases and escaped
    // paths may refer to a different blob than the apparent import.
    if (!['browser','quickjs'].includes(runtime) || Object.hasOwn(imports,'project/'+path)) return false;
    if (runtime==='browser' && (Object.keys(imports).length || !/^[\w./-]+$/.test(path))) return false;
    const {inputs,uncertain}=dependencies(path,readOnce,imports,graphs,true);
    if (uncertain) return false;
    for (const name of inputs) {
      if (checked.has(name) || name.endsWith('.json')) continue;
      if (!graphs.get(name)?.tree?.body.every(inert)) return false;
      checked.add(name);
    }
    const tree=graphs.get(path)?.tree;
    if (!tree || !independent(tree,method,state,previousRecords)) return false;
  }
  return true;
}

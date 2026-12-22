import {createHash} from 'node:crypto';

// Only this audited three.core.js (0.187.0) is eligible. Keep the exact
// declarations, including function source, constants and scratch vectors.
// A different dependency simply takes the full module until re-audited.
const coreDigest='613e370f76638fdef83926642bf256dc9615684922de1ce1f63a8583e5d78578';
export function retainedMathSource(core) {
  if(createHash('sha256').update(core).digest('hex')!==coreDigest) return;
  const declarations=[];
  let cursor=0;
  for(const prefix of [
    'const DoubleSide =','const WebGLCoordinateSystem =','const WebGPUCoordinateSystem =',
    'let _setConsoleFunction =','function enhanceLogMessage(','function warn(','function clamp(',
    'class Quaternion {','class Vector3 {','const _vector$c =','const _quaternion$5 =',
    'class Matrix4 {','const _v1$7 =','const _m1$2 =','const _zero =','const _one =',
    'const _x =','const _y =','const _z ='
  ]) {
    const start=core.indexOf('\n'+prefix)+1;
    const block=prefix.startsWith('class ') || prefix.startsWith('function ');
    const end=core.indexOf(block?'\n}':'\n',start);
    if(start<=cursor || end<=start) return;
    // Retained builders can record a caught error's stack in their output.
    // Keep original line numbers while skipping the unused source.
    declarations.push(core.slice(cursor,start).replace(/[^\n]+/g,''));
    cursor=end+(block?2:0);
    declarations.push(core.slice(start,cursor));
  }
  // Initializing the full module allocates eight UUIDs before any builder
  // runs. Advance the isolated job's deterministic stream by the same amount.
  declarations.push('\nfor(let i=0;i<32;i++) Math.random();\nexport {Matrix4,Vector3,DoubleSide};');
  return declarations.join('');
}

// Called from the private diagnostics module only. Namespace reflection,
// dynamic access to another export or a rebinding attempt forces a fresh
// isolated run with the complete library, even if the guest catches the error.
export const mathGuard=`
const Guard = Proxy;
function retry() {
  report(-3,0);
  throw Error('Full Three.js required.');
}
export function guardMath(module) {
  return new Guard(module,{
    get(target,key) {
      if(key==='Matrix4'||key==='Vector3'||key==='DoubleSide') return target[key];
      retry();
    },
    ownKeys:retry,has:retry,getOwnPropertyDescriptor:retry,getPrototypeOf:retry,
    set:retry,setPrototypeOf:retry,defineProperty:retry,deleteProperty:retry,
    isExtensible:retry,preventExtensions:retry
  });
}`;

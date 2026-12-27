// Only project Git blobs enter this WebAssembly VM. It has no host objects,
// network, filesystem or process APIs. Module names are resolved in virtual trees.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { endianness } from 'node:os';
import { posix } from 'node:path';
import { getQuickJS, Scope } from 'quickjs-emscripten';
import { builderEvaluatorSource,builderTimeLimit,builderTimeout,profileBuilders } from './authoring-evaluate.mjs';
import { sourcePath } from './source-paths.mjs';
import { mathGuard,retainedMathSource } from './source-three-math.mjs';

const library = new URL('../lib/', import.meta.url);
const three = new URL('./', import.meta.resolve('three'));
const addons = new URL('../examples/jsm/',three);
const publicModules = new Map([
  ['three', 'three/three.core.js'], ['turnkey/frame', 'lib/frame.mjs'],
  ['turnkey/doors', 'lib/doors.mjs'],
  ['turnkey/surface-finish', 'lib/surface-finish.mjs'],
  ['turnkey/furniture', 'lib/furniture.mjs'], ['turnkey/renderer-resources', 'lib/renderer-resources.mjs'],
]);
const builtins = new Map([...publicModules.values()].map(name => [
  name, readFileSync(new URL(posix.basename(name), name.startsWith('lib/') ? library : three), 'utf8')
]));
const diagnosticsModule='turnkey:build-diagnostics';
let mathSource;
const diagnosticsSource=numeric=>`const inputs = globalThis.__turnkeyBuildInputs;
delete globalThis.__turnkeyBuildInputs;
const report = inputs.report;
const parse = JSON.parse;
export function takeState() {
  const text = inputs.state;
  inputs.state = undefined;
  return JSON.parse(text);
}
export function takeJobs() {
  const jobs = inputs.jobs;
  inputs.jobs = undefined;
  for(let i=0;i<jobs.length;i++) {
    const entry=jobs[i];
    if(typeof entry==='string') jobs[i]=parse(entry);
    else {
      jobs[i]=parse(entry[0]);
      jobs[i].retained.document=parse(entry[1]);
    }
  }
  return ${numeric?'restoreAttributes(jobs)':'jobs'};
}
const BuildPromise = Promise;
const then = Function.call.bind(Promise.prototype.then);
export function finish(evaluation) {
  return new BuildPromise((resolve,reject)=>{
    then(evaluation,result=>report(-1,0,()=>resolve(JSON.stringify(result))),reject);
  });
}
export default report;`;

// This private module runs first. Convert all binary inputs before project
// code can replace the array constructor, iterator or typed-array globals.
// Every job gets an ordinary independent array, including shared inputs.
const numericSource=`
const attributes = inputs.attributes;
for(let i=0;i<attributes.length;i++) {
  const entry=attributes[i];
  entry[3]=Array.from(new Float64Array(entry[3]));
}
function restoreAttributes(jobs) {
  for(let i=0;i<attributes.length;i++) {
    const entry=attributes[i];
    jobs[entry[0]].retained.document.geometries[entry[1]].data.attributes[entry[2]].array=entry[3];
  }
  attributes.length=0;
  return jobs;
}`;

// WebAssembly reads little-endian doubles. Use JSON on other hosts.
const numericLimit=endianness()==='LE' ? 32*1024*1024 : 0;
const numericNames=['position','normal','color'];
function compactAttributes(json,shared,budget) {
  // Start from the exact JSON that would have reached QuickJS. This also
  // preserves the input conversion of -0 to 0 and nonfinite values to null.
  const value=JSON.parse(json);
  const rows=(shared?value:value?.retained?.document)?.geometries;
  if(!Array.isArray(rows)) return;
  const arrays=[];
  let bytes=0;
  for(const [i,row] of rows.entries()) for(const name of numericNames) {
    const attribute=row?.data?.attributes?.[name],values=attribute?.array;
    if(row?.type!=='BufferGeometry' || !Array.isArray(values) || values.length<4096 ||
        values.length*8>budget || !values.every(Number.isFinite)) continue;
    const buffer=new Float64Array(values).buffer;
    budget-=buffer.byteLength;
    bytes+=buffer.byteLength;
    arrays.push([i,name,buffer]);
    attribute.array=null; // Keep this own data property's location and order.
  }
  if(!arrays.length) return;
  // Short integers and repeated zeros are often smaller as JSON. All
  // replaced characters are ASCII so the length difference is in bytes.
  const compact=JSON.stringify(value);
  if(json.length-compact.length>bytes) return {json:compact,arrays};
}

function isolationError() {
  return Object.assign(Error('The isolated builder requires a full source build.'),{kind:'source_incremental_boundary'});
}

// Appended to the private first module only for a single planned job.
// Record denials on the host, even if project code catches the guest exception.
function isolatedDiagnostics(job,source) {
  const identity=JSON.stringify(job.retained ? [job.retained.kind,job.retained.id,job.retained.scopeRoomId,job.roomId] :
    [job.method,job.roomId,job.assetId]);
  const seed=createHash('sha256').update(identity).digest().readUInt32BE();
  return source+`
const define = Object.defineProperty;
function deny() {
  report(-2,0);
  throw Error('Unavailable in an isolated builder.');
}
for(const name of ['Date','performance','crypto','WeakRef','FinalizationRegistry','setTimeout','setInterval',
    'requestAnimationFrame','fetch','XMLHttpRequest','WebSocket']) {
  define(globalThis,name,{get:deny,configurable:false});
}
// Three allocates UUIDs via Math.random. Keep its sequence independent of
// other parts and of which jobs were cached.
let seed = ${seed};
Math.random = () => {
  seed = (1664525 * seed + 1013904223) >>> 0;
  return seed / 4294967296;
};
export function isolatedModule(module) {
  const method = ${JSON.stringify(job.method)};
  const builder = module[method];
  if(typeof builder !== 'function') return module;
  return {options:module.options,DEFAULT_OPTION:module.DEFAULT_OPTION,[method](options) {
    define(options,'state',{get:deny});
    return builder(options);
  }};
}`;
}

function vmMemoryUsage(runtime,vm) {
  try {
    const usage=runtime.computeMemoryUsage();
    try {
      const {malloc_count,memory_used_size}=vm.dump(usage);
      return {vmAllocationCount:malloc_count,vmUsedBytes:memory_used_size};
    } finally {usage.dispose();}
  } catch {return {};}
}

export async function runSourceBuilders(options) {
  try {return await execute(options);}
  catch(error) {
    if(!options.isolation?.math || error.kind!=='source_math_boundary') throw error;
    return execute({...options,isolation:{...options.isolation,math:false}});
  }
}

async function execute({jobs, read, state, imports={}, runtime:kind="quickjs",
  deadlineAt,quickjsTimeoutMs=90_000,assemblyReserveMs=15_000,onProfile,isolation,onDocuments,numericInputs=false}) {
  if(isolation!==undefined && (kind!=='quickjs' || state!==undefined || jobs.length!==1 ||
      !(jobs[0].retained ? jobs[0].method==='editRetainedPart' :
        (jobs[0].method==='buildRoom' && jobs[0].roomId || jobs[0].method==='buildAsset' && jobs[0].assetId)) ||
      !(isolation?.allowedPaths instanceof Set) || !isolation.allowedPaths.has(jobs[0].path))) throw isolationError();
  if (kind === 'browser') {
    const {runBrowserBuilders} = await import('./authoring-browser.mjs');
    return runBrowserBuilders({jobs,read,state,imports,deadlineAt,assemblyReserveMs,onProfile});
  }
  if (kind !== 'quickjs') throw Error('Unknown source runtime ' + kind);
  const math=isolation?.math && (mathSource??=retainedMathSource(builtins.get('three/three.core.js'))??false);
  let retryMath=false;
  const timeoutMs=builderTimeLimit(deadlineAt,quickjsTimeoutMs,assemblyReserveMs);
  const deadline=Date.now()+timeoutMs;
  const profile=profileBuilders({jobs,runtime:kind,onProfile});
  let endStage=profile.stage('Initialize QuickJS',{selectedJobCount:jobs.length,timeoutMs});
  let runtime,vm,interrupted=false,endSerialization,serialize,denied=false;
  let sourceModuleCount=0,sourceModuleBytes=0,sourceModuleLoadMs=0;
  let numericInputBytes=0,numericCount=0,numericBudget=numericLimit;
  const checkDeadline=()=>{
    if(Date.now()<deadline) return;
    interrupted=true;
    throw builderTimeout(kind,timeoutMs);
  };
  const moduleMetrics=()=>({sourceModuleCount,sourceModuleBytes,sourceModuleLoadMs:Math.round(sourceModuleLoadMs)});
  try {
    checkDeadline();
    const engine=await getQuickJS();
    checkDeadline();
    runtime=engine.newRuntime();
    runtime.setInterruptHandler(()=>{
      if(Date.now()>=deadline) interrupted=true;
      return interrupted || denied;
    });
    runtime.setMemoryLimit(192 * 1024 * 1024);
    runtime.setMaxStackSize(1024 * 1024);
    // A dynamic import may catch a resolution or read failure. Such a result
    // cannot establish that the planned dependency closure was sufficient.
    const planned=fn=>!isolation ? fn : (...args)=>{
      try {return fn(...args);}
      catch(error) {
        denied=true;
        throw error;
      }
    };
    runtime.setModuleLoader(planned(name => {
      if (name===diagnosticsModule) {
        const base=diagnosticsSource(numericCount);
        return (isolation ? isolatedDiagnostics(jobs[0],base)+(math?mathGuard:'') : base)+(numericCount?numericSource:'');
      }
      if (math && name==='three/three.core.js') return math;
      if (builtins.has(name)) return builtins.get(name);
      if (name.startsWith('addons/')) {
        const path = sourcePath(name.slice(7));
        if (!/^[\w./-]+\.js$/.test(path)) throw Error('Unavailable Three.js add-on ' + path);
        return readFileSync(new URL(path,addons),'utf8');
      }
      if (!name.startsWith('project/')) throw Error('Unavailable source module ' + name);
      const started=performance.now(), path=sourcePath(name.slice(8));
      if(isolation && !isolation.allowedPaths.has(path)) throw isolationError();
      sourceModuleCount++;
      try {
        const bytes = read(path);
        if (!bytes) throw Error('Missing source module ' + path);
        sourceModuleBytes += bytes.length;
        if (sourceModuleBytes > 32 * 1024 * 1024) throw Error('The builder dependency graph exceeds 32 MiB.');
        const text = new TextDecoder('utf8', {fatal:true}).decode(bytes);
        return path.endsWith('.json') ? 'export default JSON.parse(' + JSON.stringify(text) + ')' : text;
      } finally {sourceModuleLoadMs+=performance.now()-started;}
    }), planned((base,name) => {
      if (base==='driver' && name===diagnosticsModule) return name;
      if (math && base!=='driver' && publicModules.has(name)) {
        retryMath=true;
        throw isolationError();
      }
      if (publicModules.has(name)) return publicModules.get(name);
      if (name.startsWith('three/addons/')) return 'addons/' + sourcePath(name.slice(13));
      if (Object.hasOwn(imports,name)) return 'project/' + sourcePath(imports[name]);
      if (base === 'driver' && name.startsWith('project/')) return 'project/' + sourcePath(name.slice(8));
      if (!name.startsWith('./') && !name.startsWith('../')) throw Error('Unresolved project dependency ' + name);
      const path = posix.normalize(posix.join(posix.dirname(base),name));
      if (path.split('/')[0] !== base.split('/')[0]) throw Error('Import outside the module tree.');
      return path;
    }));
    vm=runtime.newContext();
    endStage();
    endStage=profile.stage('Serialize builder inputs');
    const stateJson=isolation?'':JSON.stringify(state);
    // Keep data out of the module source. Each JSON string can be released
    // as soon as its job is parsed, without retaining a second full copy.
    let jobBytes=2+Math.max(0,jobs.length-1);
    Scope.withScope(scope=>{
      const progress=scope.manage(vm.newFunction('turnkeyBuildProgress',(job,status,callback)=>{
        const index=vm.getNumber(job), phase=vm.getNumber(status);
        if(index===-3 && math) retryMath=denied=true;
        else if(index===-2 && isolation) denied=true;
        else if(index===-1) {
          if(serialize) throw Error('Duplicate builder result.');
          serialize=callback.dup();
        } else profile.progress(index,phase,interrupted);
      }));
      const inputs=scope.manage(vm.newObject()),jobData=scope.manage(vm.newArray());
      vm.setProp(inputs,'report',progress);
      vm.setProp(inputs,'state',scope.manage(vm.newString(stateJson)));
      // Several retained parts can reference the same verified geometry.
      // Share the input string only. Each job still parses its own writable
      // document, with the original key order and logical input byte count.
      const counts=new WeakMap(),shared=new WeakMap();
      if(jobs.length>1) for(const job of jobs) {
        checkDeadline();
        const doc=job.retained?.document;
        if(!doc || typeof doc!=='object') continue;
        counts.set(doc,(counts.get(doc)??0)+1);
      }
      let attributes;
      function encode(value,doc,copies) {
        const json=JSON.stringify(value),size=Buffer.byteLength(json);
        const compact=numericInputs===true && numericBudget>=4096*8*copies && size<=48*1024*1024 &&
          Array.isArray(doc?.geometries) && doc.geometries.some(row=>numericNames.some(name=>{
            const array=row?.data?.attributes?.[name]?.array;
            return row?.type==='BufferGeometry' && Array.isArray(array) && array.length>=4096;
          })) && compactAttributes(json,copies>1,numericBudget/copies);
        const arrays=compact?.arrays?.map(([index,name,buffer])=>{
          numericBudget-=copies*buffer.byteLength;
          numericInputBytes+=buffer.byteLength;
          return [index,name,scope.manage(vm.newArrayBuffer(buffer))];
        });
        return {text:scope.manage(vm.newString(compact?.json??json)),size,arrays};
      }
      for(const [index,job] of jobs.entries()) {
        checkDeadline();
        const doc=job.retained?.document;
        const copies=counts.get(doc)??1;
        let data;
        if(copies>1) {
          data=shared.get(doc);
          if(!data) {
            data=encode(doc,doc,copies);
            shared.set(doc,data);
          }
          const header=JSON.stringify({...job,retained:{...job.retained,document:null}});
          const entry=scope.manage(vm.newArray());
          vm.setProp(entry,0,scope.manage(vm.newString(header)));
          vm.setProp(entry,1,data.text);
          vm.setProp(jobData,index,entry);
          profile.inputBytes[index]=Buffer.byteLength(header)-4+data.size; // replace null
        } else {
          data=encode(job,doc,1);
          vm.setProp(jobData,index,data.text);
          profile.inputBytes[index]=data.size;
        }
        for(const [row,name,buffer] of data.arrays??[]) {
          attributes??=scope.manage(vm.newArray());
          const entry=scope.manage(vm.newArray());
          vm.setProp(entry,0,scope.manage(vm.newNumber(index)));
          vm.setProp(entry,1,scope.manage(vm.newNumber(row)));
          vm.setProp(entry,2,scope.manage(vm.newString(name)));
          vm.setProp(entry,3,buffer);
          vm.setProp(attributes,numericCount++,entry);
        }
        jobBytes+=profile.inputBytes[index];
      }
      vm.setProp(inputs,'jobs',jobData);
      if(attributes) vm.setProp(inputs,'attributes',attributes);
      vm.setProp(vm.global,'__turnkeyBuildInputs',inputs);
    });
    const entryImports=jobs.map((job,i) => 'import * as b' + i + ' from ' + JSON.stringify('project/' + sourcePath(job.path)) + ';');
    const program = [
      // The first imported module captures and removes the private inputs before
      // project modules execute. The normalizer only admits this import from the driver.
      `import report,{takeState,takeJobs,finish${isolation?',isolatedModule':''}${math?',guardMath':''}} from '${diagnosticsModule}';`, ...entryImports, "import * as THREE from 'three';",
      isolation?'const state = undefined;':'const state = takeState();',
      'const jobs = takeJobs();',
      isolation?'const builders = [isolatedModule(b0)];':'const builders = [' + jobs.map((_,i) => 'b' + i).join(',') + '];',
      'const evaluate = ' + builderEvaluatorSource() + ';',
      `globalThis.buildResult = finish(evaluate(${math?'guardMath(THREE)':'THREE'},jobs,state,(_,i)=>builders[i],report));`
    ].join('\n');
    endStage({stateBytes:Buffer.byteLength(stateJson),jobBytes,programBytes:Buffer.byteLength(program),
      ...(numericInputBytes?{numericInputBytes}:{})});
    endStage=profile.stage('Evaluate driver and load modules');
    checkDeadline();
    vm.unwrapResult(vm.evalCode(program,'driver',{type:'module'})).dispose();
    endStage(moduleMetrics());
    endStage=profile.stage('Run QuickJS jobs');
    // QuickJS can abort during teardown if a large stringify triggers GC inside
    // a promise reaction. Run the guest continuation synchronously at that same
    // queue position, before any later microtasks can mutate the documents.
    while(!serialize && runtime.hasPendingJob()) {
      checkDeadline();
      vm.unwrapResult(runtime.executePendingJobs(1));
      if(denied) throw isolationError();
    }
    if(serialize) {
      checkDeadline();
      endSerialization=profile.stage('Serialize builder output');
      vm.unwrapResult(vm.callFunction(serialize,vm.undefined)).dispose();
      endSerialization();
      endSerialization=undefined;
      vm.unwrapResult(runtime.executePendingJobs());
    }
    if(denied) throw isolationError();
    const promise = vm.getProp(vm.global,'buildResult');
    try {
      const result = vm.getPromiseState(promise);
      if (result.type === 'pending') throw Error('A builder is waiting on an unavailable external resource.');
      if (result.type === 'rejected') {
        try { throw Error(String(vm.dump(result.error)?.message ?? 'Source builder failed.')); }
        finally { result.error.dispose(); }
      }
      endStage({...moduleMetrics(),...(onProfile?vmMemoryUsage(runtime,vm):{})});
      endStage=profile.stage('Deserialize builder output');
      try {
        const output=vm.getString(result.value), parsed=JSON.parse(output);
        endStage({outputBytes:Buffer.byteLength(output)});
        onDocuments?.(output);
        return parsed;
      }
      finally { result.value.dispose(); }
    } finally { promise.dispose(); }
  } catch(error) {
    const status=interrupted?'interrupted':'failed';
    profile.finish(status);
    endSerialization?.(undefined,status);
    endStage(moduleMetrics(),status);
    if(interrupted) throw builderTimeout(kind,timeoutMs);
    if(retryMath) throw Object.assign(Error('Full Three.js required.'),{kind:'source_math_boundary'});
    if(denied) throw isolationError();
    throw error;
  } finally {
    serialize?.dispose();
    try {vm?.dispose();}
    finally {runtime?.dispose();}
  }
}

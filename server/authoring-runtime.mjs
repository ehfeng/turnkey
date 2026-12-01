// Only project Git blobs enter this WebAssembly VM. It has no host objects,
// network, filesystem or process APIs. Module names are resolved in virtual trees.
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { getQuickJS } from 'quickjs-emscripten';
import { sourcePath } from './source-paths.mjs';

const library = new URL('../lib/', import.meta.url);
const three = new URL('./', import.meta.resolve('three'));
const publicModules = new Map([
  ['three', 'three/three.core.js'], ['turnkey/frame', 'lib/frame.mjs'],
  ['turnkey/furniture', 'lib/furniture.mjs'], ['turnkey/renderer-resources', 'lib/renderer-resources.mjs'],
]);
const builtins = new Map([...publicModules.values()].map(name => [
  name, readFileSync(new URL(posix.basename(name), name.startsWith('lib/') ? library : three), 'utf8')
]));

export async function runSourceBuilders({jobs, read, state}) {
  const engine = await getQuickJS();
  const runtime = engine.newRuntime();
  const deadline = Date.now() + 40_000;
  runtime.setInterruptHandler(() => Date.now() > deadline);
  runtime.setMemoryLimit(192 * 1024 * 1024);
  runtime.setMaxStackSize(1024 * 1024);
  let totalBytes = 0;
  runtime.setModuleLoader(name => {
    if (builtins.has(name)) return builtins.get(name);
    if (!name.startsWith('project/')) throw Error('Unavailable source module ' + name);
    const path = sourcePath(name.slice(8));
    const bytes = read(path);
    if (!bytes) throw Error('Missing source module ' + path);
    totalBytes += bytes.length;
    if (totalBytes > 32 * 1024 * 1024) throw Error('The builder dependency graph exceeds 32 MiB.');
    const text = new TextDecoder('utf8', {fatal:true}).decode(bytes);
    return path.endsWith('.json') ? 'export default JSON.parse(' + JSON.stringify(text) + ')' : text;
  }, (base, name) => {
    if (publicModules.has(name)) return publicModules.get(name);
    if (base === 'driver' && name.startsWith('project/')) return 'project/' + sourcePath(name.slice(8));
    if (!name.startsWith('./') && !name.startsWith('../')) throw Error('Unresolved project dependency ' + name);
    const path = posix.normalize(posix.join(posix.dirname(base),name));
    if (path.split('/')[0] !== base.split('/')[0]) throw Error('Import outside the module tree.');
    return path;
  });
  const vm = runtime.newContext();
  try {
    const imports = jobs.map((job,i) => 'import * as b' + i + ' from ' + JSON.stringify('project/' + sourcePath(job.path)) + ';');
    const program = [
      ...imports, "import * as THREE from 'three';",
      'const state = JSON.parse(' + JSON.stringify(JSON.stringify(state)) + ');',
      'const jobs = ' + JSON.stringify(jobs) + ';',
      'const builders = [' + jobs.map((_,i) => 'b' + i).join(',') + '];',
      'globalThis.buildResult = (async () => {',
      ' const documents = [];',
      ' for (const [i, job] of jobs.entries()) {',
      '   const fn = builders[i][job.method];',
      '   if (typeof fn !== "function") throw Error(job.path + " must export " + job.method);',
      '   const group = await fn({THREE,state,roomId:job.roomId,option:job.option ?? "",furniture:job.furniture ?? [],withLevelShell:true});',
      '   if (!group?.isObject3D) throw Error(job.path + " must return a Three.js object");',
      '   documents.push(group.toJSON());',
      ' }',
      ' return JSON.stringify(documents);',
      '})();'
    ].join('\n');
    vm.unwrapResult(vm.evalCode(program,'driver',{type:'module'})).dispose();
    vm.unwrapResult(runtime.executePendingJobs());
    const promise = vm.getProp(vm.global,'buildResult');
    try {
      const result = vm.getPromiseState(promise);
      if (result.type === 'pending') throw Error('A builder is waiting on an unavailable external resource.');
      if (result.type === 'rejected') {
        try { throw Error(String(vm.dump(result.error)?.message ?? 'Source builder failed.')); }
        finally { result.error.dispose(); }
      }
      try { return JSON.parse(vm.getString(result.value)); }
      finally { result.value.dispose(); }
    } finally { promise.dispose(); }
  } finally { vm.dispose(); runtime.dispose(); }
}

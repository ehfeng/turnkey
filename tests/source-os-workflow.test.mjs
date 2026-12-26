import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Module} from 'node:module';
import test from 'node:test';

// Stand in only for the runtime class. The workflow and seed ID come from
// the shipped template and package exports.
function resolve(name,context,next) {
  if(name==='cloudflare:workers') return {shortCircuit:true,url:'data:text/javascript,export class WorkflowEntrypoint {}'};
  return next(name,context);
}
const hooks=Module.registerHooks ? Module.registerHooks({resolve})
  : Module.register('data:text/javascript,'+encodeURIComponent('export '+resolve));
const {default:worker,PrepareSourceOS,PrewarmSourceRuntime}=await import('../templates/hosted-source/compute-worker.mjs');
hooks?.deregister();
const config=JSON.parse(readFileSync(new URL('../templates/hosted-source/compute.wrangler.jsonc',import.meta.url)));
const step={do:(_name,_opts,task)=>task()};
const envFor=reply=>({
  ...config.vars,
  SOURCE_COMPUTE:{
    idFromName:name=>name,
    get(name) {
      assert.match(name,/turnkey-os/);
      return {fetch(url,init){
        assert.equal(new URL(url).pathname,'/internal/os-snapshot');
        assert.deepEqual(init,{method:'POST'});
        return reply();
      }};
    }
  }
});
const run=env=>Object.assign(new PrepareSourceOS(),{env}).run({payload:{id:'untrusted'}},step);

test('operators can prime and reuse the configured OS through the private Workflow only',async()=>{
  assert.equal(config.workers_dev,false);
  assert.equal(config.preview_urls,false);
  assert.equal(config.workflows[0].class_name,PrepareSourceOS.name);
  assert.equal((await worker.fetch(new Request('https://invalid.test/internal/os-snapshot',{method:'POST'}))).status,404);
  for(const created of [true,false]){
    const receipt=await run(envFor(()=>Response.json({snapshot:{id:'clean-os',extra:1},created})));
    assert.deepEqual(receipt,{id:'clean-os',created});
  }
});

test('priming rejects disabled, failed and incomplete seeds',async()=>{
  await assert.rejects(run({}),/Configure/);
  await assert.rejects(run(envFor(()=>new Response(null,{status:503}))),/preparation failed/);
  for(const receipt of [{snapshot:{},created:true},{snapshot:{id:'ok'}},{snapshot:{id:0},created:true}])
    await assert.rejects(run(envFor(()=>Response.json(receipt))),/Invalid source OS/);
});

const digest='d'.repeat(64);
const prewarm=env=>Object.assign(new PrewarmSourceRuntime(),{env}).run({
  payload:{projectId:'other',runtimeDigest:'a'.repeat(64),url:'https://invalid.test/'}
},step);
const runtimeEnv=reply=>({
  SOURCE_PROJECT_ID:'orchard',SOURCE_RUNTIME_SHA256:digest,
  SOURCE_COMPUTE:{
    idFromName(name) {
      assert.equal(name,JSON.stringify(['orchard',digest]));
      return 'private-compiler';
    },
    get(id) {
      assert.equal(id,'private-compiler');
      return {fetch(url,init){
        assert.equal(url,'http://compute/prewarm');
        assert.deepEqual(init,{method:'POST'});
        return reply();
      }};
    }
  }
});

test('the private runtime workflow warms only the configured compiler, without a public route',async()=>{
  assert.deepEqual(config.workflows.find(item=>item.class_name===PrewarmSourceRuntime.name),{
    name:'turnkey-prewarm-source-runtime',binding:'PREWARM_RUNTIME',class_name:'PrewarmSourceRuntime'
  });
  assert.equal((await worker.fetch(new Request('https://invalid.test/prewarm',{method:'POST'}))).status,404);
  // POST /prewarm is served by SourceCompute.fetch in server/source-container.mjs.
  const receipt={ok:true,runtimeDigest:digest};
  assert.deepEqual(await prewarm(runtimeEnv(()=>Response.json(receipt))),receipt);
  assert.deepEqual(await prewarm(runtimeEnv(()=>Response.json({...receipt,extra:'ignored'}))),receipt);
});

test('runtime prewarm rejects bad pins, failed responses and missing or mismatched evidence',async()=>{
  for(const override of [{SOURCE_COMPUTE:null},{SOURCE_PROJECT_ID:undefined},{SOURCE_PROJECT_ID:' '},
      {SOURCE_PROJECT_ID:'orchard\n'},{SOURCE_RUNTIME_SHA256:'abc'},{SOURCE_RUNTIME_SHA256:[digest]}]) {
    await assert.rejects(prewarm({...runtimeEnv(()=>assert.fail()),...override}),/Configure/);
  }
  await assert.rejects(prewarm(runtimeEnv(()=>new Response(null,{status:503}))),/prewarm failed/);
  for(const receipt of [null,{ok:true},{runtimeDigest:digest},{ok:'true',runtimeDigest:digest},
      {ok:false,runtimeDigest:digest},{ok:true,runtimeDigest:'a'.repeat(64)}]) {
    await assert.rejects(prewarm(runtimeEnv(()=>Response.json(receipt))),/Invalid source runtime/);
  }
});

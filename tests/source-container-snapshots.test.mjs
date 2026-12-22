import assert from 'node:assert/strict';
import test from 'node:test';
import {SourceCompute,sourceSnapshotId} from '../server/source-container.mjs';

const path='/internal/os-snapshot';
const post=(route,body)=>new Request('http://compute'+route,{method:'POST',body});
const digest='a'.repeat(64);
const custom={vcpu:1,memoryMib:4096,diskMb:8000};

// https://developers.cloudflare.com/containers/api/durable-object-container/#snapshotcontainer
// https://developers.cloudflare.com/containers/api/durable-object-container/#start
// start() is synchronous. It can fail later, while exec() waits for startup.
// Only use id from the opaque handle, with no assumptions about its format.
function cluster() {
  const state={snapshots:0,requests:[],archives:[]};
  const namespace={
    idFromName:name=>({name,equals(other){return this.name===other.name;}}),
    get(id) {
      assert.ok(id.equals(seed.ctx.id));
      return {fetch(request) {
        state.requests.push(request);
        return seed.actor.fetch(request);
      }};
    }
  };
  const os={SOURCE_COMPUTE:namespace,SOURCE_OS_SNAPSHOT:'r2',SOURCE_BROWSER_RUNTIME:'chromium',SOURCE_COMPUTE_CPU:'1'};
  function member(id,env) {
    const storage=new Map();
    storage.put=storage.set;
    storage.setAlarm=async()=>{};
    const container={
      running:false,starts:[],commands:[],forwards:[],stops:0,
      start(config) {
        assert.equal(this.running,false);
        this.starts.push(config);
        if(config.containerSnapshot&&this.failure==='sync') throw Error('No such snapshot');
        this.running=true;
      },
      async destroy(){this.stops++;this.running=false;},
      async setInactivityTimeout(){},
      async snapshotContainer() {
        assert.equal(this,seed.container);
        assert.ok(this.running);
        if(this.failure==='disabled') throw Error('Snapshots unavailable');
        return {id:'base-'+(++state.snapshots)};
      },
      async exec(args,options) {
        this.commands.push({args,options});
        if(this.failure==='async'&&this.starts.at(-1).containerSnapshot)
          throw Error('Could not restore');
        const failed=this.failure==='invalid'&&options.stdin;
        return {output:async()=>args[0]==='node'?new Promise(()=>{}):{
          exitCode:failed?1:0,stderr:new Uint8Array()
        }};
      },
      getTcpPort() {
        return {fetch:async request=>{
          if(request==='http://compute/health') return Response.json({runtimeDigest:env.SOURCE_RUNTIME_SHA256});
          this.forwards.push(request.url);
          return new Response('job accepted');
        }};
      }
    };
    const ctx={container,id,storage};
    return {ctx,env,container,actor:new SourceCompute(ctx,env)};
  }
  // No runtime, credentials or project details are required for provisioning.
  const seed=member(sourceSnapshotId(os),os);
  const compiler=(project,runtime=digest)=>member(namespace.idFromName(JSON.stringify([project,runtime])),{
    ...os,SOURCE_RUNTIME_SHA256:runtime,SOURCE_REPOSITORY_REMOTE:'https://example.invalid/'+project+'.git',
    SOURCE_REPOSITORY_ID:project,SOURCE_RUNTIME:{get:async key=>{
      state.archives.push(key);
      return new Response('fixture archive');
    }},
  });
  return {state,os,seed,compiler};
}

test('only the private seed identity can prime, read or expire the versioned OS snapshot',async()=>{
  const {os,seed,compiler}=cluster();
  assert.equal(sourceSnapshotId({...os,SOURCE_OS_SNAPSHOT:''}),null);
  assert.equal(sourceSnapshotId({...os,SOURCE_COMPUTE:undefined}),null);
  assert.throws(()=>sourceSnapshotId({...os,SOURCE_OS_SNAPSHOT:'../invalid'}),/Invalid/);
  for(const change of [{SOURCE_OS_SNAPSHOT:'r3'},{SOURCE_BROWSER_RUNTIME:undefined}])
    assert.ok(!seed.ctx.id.equals(sourceSnapshotId({...os,...change})));

  const actor=compiler('annex');
  for(const route of [path,path+'/expired'])
    assert.equal((await actor.actor.fetch(post(route,'base-1'))).status,404);
  assert.equal((await seed.actor.fetch(post('/prewarm'))).status,404);
  assert.equal((await seed.actor.fetch(post('/jobs'))).status,404);
  await assert.rejects(seed.actor.start(),/seed cannot serve/);
  assert.equal(actor.container.starts.length+seed.container.starts.length,0);

  const response=await seed.actor.fetch(post(path,'{"snapshot":{"id":"untrusted"}}'));
  assert.deepEqual(await response.json(),{created:true,snapshot:{id:'base-1'}});
  assert.equal(response.headers.get('cache-control'),'no-store');
  const revived=new SourceCompute(seed.ctx,seed.env);
  assert.deepEqual(await (await revived.fetch(post(path))).json(),{created:false,snapshot:{id:'base-1'}});
  assert.equal(seed.container.running,false);
  assert.deepEqual(seed.container.starts,[{
    image:'cloudflare/debian-trixie',instance:custom,entrypoint:['sleep','infinity'],enableInternet:true
  }]);
  const [{args,options}]=seed.container.commands;
  assert.deepEqual(options,{env:{TURNKEY_INSTALL_CHROMIUM:'1'},stdout:'ignore',stderr:'pipe'});
  assert.match(args.at(-1),/test ! -e \/opt\/turnkey/);
  assert.match(args.at(-1),/test -x \/usr\/bin\/chromium/);
  assert.equal(seed.container.commands.length,1);
});

test('two projects share one pristine OS seed and each verifies and launches its own runtime',async()=>{
  const {state,seed,compiler}=cluster();
  const actors=[compiler('annex'),compiler('loft','b'.repeat(64))];
  const results=await Promise.all(actors.map(({actor})=>actor.fetch(post('/jobs'))));
  assert.deepEqual(await Promise.all(results.map(r=>r.text())),['job accepted','job accepted']);
  assert.equal(state.snapshots,1);
  assert.equal(seed.container.starts.length,1);
  for(const request of state.requests) {
    assert.equal(request.url,'http://compute'+path);
    assert.deepEqual([...request.headers],[]);
    assert.equal(request.body,null);
  }
  for(const {env,container} of actors) {
    const {SOURCE_RUNTIME_SHA256:runtime,SOURCE_REPOSITORY_ID:project}=env;
    assert.ok(state.archives.includes('runtime/'+runtime+'.tgz'));
    assert.equal(container.starts.length,1);
    const [start]=container.starts;
    assert.deepEqual(start.instance,custom);
    assert.deepEqual(start.containerSnapshot,{id:'base-1'});
    assert.equal(Object.hasOwn(start,'image'),false);
    const [os,setup,server]=container.commands;
    assert.equal(os.options.stdin,undefined);
    assert.equal(setup.options.env.TURNKEY_RUNTIME_SHA256,runtime);
    assert.match(setup.args.at(-1),/sha256sum -c -/);
    assert.equal(server.options.user,'65534:65534');
    assert.deepEqual(JSON.parse(server.options.env.TURNKEY_REMOTES),{[project]:env.SOURCE_REPOSITORY_REMOTE});
    assert.equal(container.forwards.length,1);
  }
});

for(const failure of ['sync','async']) test(failure+' restore failure uses one fresh disk and invalidates only the expired seed',async()=>{
  const {seed,compiler,state}=cluster();
  const {container,actor}=compiler('loft');
  container.failure=failure;
  await actor.fetch(post('/jobs'));
  assert.deepEqual(container.starts.map(s=>s.containerSnapshot?.id??s.image),['base-1','cloudflare/debian-trixie']);
  assert.equal(state.archives.length,1);
  assert.equal(container.forwards.length,1);
  const second=await (await seed.actor.fetch(post(path))).json();
  assert.deepEqual(second,{snapshot:{id:'base-2'},created:true});
  await seed.actor.fetch(post(path+'/expired','base-1'));
  assert.equal((await (await seed.actor.fetch(post(path))).json()).snapshot.id,'base-2');
});

test('failed seed creation falls back, backs off across restarts and retries after five minutes',async t=>{
  let now=50_000;
  t.mock.method(Date,'now',()=>now);
  const {seed,compiler}=cluster();
  seed.container.failure='disabled';
  const {container,actor}=compiler('loft');
  await actor.fetch(post('/jobs'));
  assert.equal(seed.container.running,false);
  assert.deepEqual(container.starts.map(s=>s.image),['cloudflare/debian-trixie']);
  assert.equal(container.forwards.length,1);
  seed.actor=new SourceCompute(seed.ctx,seed.env);
  seed.container.failure=null;
  now+=299999;
  const another=compiler('annex');
  await another.actor.fetch(post('/jobs'));
  assert.equal(seed.container.starts.length,1);
  assert.equal(another.container.starts[0].image,'cloudflare/debian-trixie');
  now++;
  const after=compiler('terrace');
  await after.actor.fetch(post('/jobs'));
  assert.equal(seed.container.starts.length,2);
  assert.equal(after.container.starts[0].containerSnapshot.id,'base-1');
});

test('archive failure after restore cannot fall through to a retry, launch or job',async()=>{
  const {state,compiler}=cluster();
  const {actor,container}=compiler('loft');
  container.failure='invalid';
  await assert.rejects(actor.fetch(post('/jobs')),/runtime setup failed/);
  assert.equal(container.running,false);
  assert.equal(container.starts.length,1);
  assert.equal(state.archives.length,1);
  assert.equal(state.requests.length,1);
  assert.deepEqual(container.commands.map(c=>c.args[0]),['sh','sh']);
  assert.deepEqual(container.forwards,[]);
});

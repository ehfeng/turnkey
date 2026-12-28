import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {SourceCompute,createHostedSourceCompute} from '../server/source-container.mjs';
import {computeTiming,withComputeTiming} from '../server/source-compute-timing.mjs';

const runtimeDigest='a'.repeat(64);
const ready=()=>Response.json({runtimeDigest});
const job=()=>new Request('http://private-compute/jobs/loom',{method:'POST',body:'start'});

function fixture(t,health,serverOutput=new Promise(()=>{})) {
  const state={elapsed:0,probes:0,starts:0,ports:0,commands:[],forwarded:[],waits:[],alarms:[],timeouts:[]};
  t.mock.method(Date,'now',()=>10_000+state.elapsed);
  t.mock.method(performance,'now',()=>state.elapsed);
  t.mock.method(globalThis,'setTimeout',(callback,delay)=>{
    state.elapsed+=delay;
    state.waits.push(delay);
    queueMicrotask(callback);
  });
  // https://developers.cloudflare.com/containers/api/durable-object-container/#gettcpport
  // GET /health is served by Turnkey's source-compute-node.mjs.
  const container={
    running:false,
    start({labels,instance}){this.running=true;this.labels=labels;state.instance=instance;state.starts++;},
    async inspect(){return {labels:this.labels};},
    async destroy(){this.running=false;},
    async setInactivityTimeout(ms){state.timeouts.push(ms);},
    getTcpPort(port) {
      assert.equal(port,8080);
      const handle=++state.ports;
      return {async fetch(input,options) {
        if(input==='http://compute/health') {
          state.probes++;
          return health(state,handle,options?.signal);
        }
        state.forwardedPort=handle;
        state.forwarded.push([input.method,input.url,await input.text()]);
        return new Response('done');
      }};
    },
    async exec([command]) {
      state.commands.push(command);
      return {output:async()=>command==='sh'?{exitCode:0}:serverOutput};
    },
  };
  const storage={
    async setAlarm(time){state.next=time;state.alarms.push(time-Date.now());},
    async getAlarm(){return state.next??null;}
  };
  const actor=new SourceCompute({container,storage},{
    SOURCE_RUNTIME_SHA256:runtimeDigest,SOURCE_REPOSITORY_ID:'loom',
    SOURCE_REPOSITORY_REMOTE:'https://example.invalid/loom.git',
    SOURCE_RUNTIME:{get:async()=>new Response('archive')},
  });
  return {actor,state,container};
}

test('shared hosts authorize each request before starting or joining a scoped compiler',async t=>{
  const {actor,state,container}=fixture(t,ready);
  const host={
    seedEnvironment:()=>undefined,allowSeedRequest:()=>false,
    async resolveRequest(ctx,registry,request) {
      assert.equal(ctx,actor.ctx);
      assert.equal(registry,registryOnly);
      const scope=request.headers.get('scope');
      if(!scope) return null;
      return {env:actor.env,request:new Request(request,{headers:{}}),scope};
    }
  };
  const registryOnly={};
  assert.throws(()=>createHostedSourceCompute(actor.ctx,registryOnly),/required/);
  assert.throws(()=>createHostedSourceCompute(actor.ctx,registryOnly,{}),/Incomplete/);
  assert.throws(()=>createHostedSourceCompute(actor.ctx,registryOnly,{...host,seedEnvironment:()=>({})}),/seed identity/);
  const shared=createHostedSourceCompute(actor.ctx,registryOnly,host);
  await assert.rejects(shared.start(),/authorized request/);
  const denied=await shared.fetch(job());
  assert.equal(denied.status,403);
  assert.equal(denied.headers.get('Cache-Control'),'no-store');
  assert.equal(state.starts,0);
  const send=scope=>{
    const request=job();
    request.headers.set('scope',scope);
    return shared.fetch(request);
  };
  const results=await Promise.all([send('east'),send('west'),send('east')]);
  assert.deepEqual(results.map(r=>r.status),[200,403,200]);
  assert.equal(state.starts,1);
  assert.deepEqual(container.labels,{runtime:runtimeDigest,sourceScope:createHash('sha256').update('east').digest('hex')});
  assert.equal((await shared.fetch(job())).status,403);
  assert.equal(state.forwarded.length,2);
  const revived=new SourceCompute(actor.ctx,registryOnly,host);
  const next=job();
  next.headers.set('scope','east');
  assert.equal((await revived.fetch(next)).status,200);
  assert.equal(state.starts,1);
  const different=job();
  different.headers.set('scope','west');
  assert.equal((await new SourceCompute(actor.ctx,registryOnly,host).fetch(different)).status,200);
  assert.equal(state.starts,2);
});

test('cold startup can take twelve seconds without reinstalling or replaying queued jobs',async t=>{
  let canceled=0;
  const {actor,state}=fixture(t,({elapsed})=>elapsed>=12000?ready():
    new Response(new ReadableStream({cancel(){canceled++;}}),{status:503}));
  const jobs=[job(),job()];
  const results=await Promise.all(jobs.map(input=>actor.fetch(input)));
  assert.deepEqual(await Promise.all(results.map(r=>r.text())),['done','done']);
  assert.deepEqual(results.map(computeTiming),[
    {computeState:'cold',computePrewarm:false,computeWaitMs:12000,computeStartupMs:12000},
    {computeState:'join',computePrewarm:false,computeWaitMs:12000,computeStartupMs:12000}
  ]);
  assert.equal(state.elapsed,12000);
  assert.equal(state.probes,19);
  assert.equal(canceled,18);
  assert.equal(state.starts,1);
  assert.deepEqual(state.commands,['sh','node']);
  assert.deepEqual(state.forwarded,jobs.map(input=>[input.method,input.url,'start']));
});

for(const [label,body] of [['missing',{}],['wrong',{runtimeDigest:'b'.repeat(64)}]]) {
  test('a '+label+' digest exhausts forty probes without forwarding the job',async t=>{
    const {actor,state}=fixture(t,()=>Response.json(body));
    await assert.rejects(actor.fetch(job()),/did not pass its readiness check/);
    assert.equal(state.probes,40);
    assert.deepEqual(state.waits,[...Array(8).fill(250),...Array(31).fill(1000)]);
    assert.deepEqual(state.forwarded,[]);
  });
}

test('an exited process ends the readiness wait early',async t=>{
  const {actor,state}=fixture(t,()=>{throw Error('Connection refused');},Promise.resolve({exitCode:1}));
  await assert.rejects(actor.fetch(job()),/stopped during startup: exit 1/);
  assert.ok(state.probes<3);
  assert.deepEqual(state.forwarded,[]);
});

// A failed tunnel can stay failed until the next getTcpPort lookup.
// https://github.com/cloudflare/workerd/blob/main/src/workerd/api/container.c%2B%2B#L1372-L1375
test('a refused connection is replaced before forwarding the job',async t=>{
  const {actor,state}=fixture(t,(_,handle,signal)=>{
    assert.ok(signal instanceof AbortSignal);
    if(handle===1) throw Error('Connection refused');
    return ready();
  });
  assert.equal(await (await actor.fetch(job())).text(),'done');
  assert.equal(state.probes,2);
  assert.equal(state.forwardedPort,2);
  assert.equal(state.forwarded.length,1);
  assert.equal(state.starts,1);
});

test('a busy, running compiler gets a longer but bounded first probe',async t=>{
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  const deadlines=[];
  t.mock.method(AbortSignal,'timeout',ms=>{deadlines.push(ms);return timeout(ms);});
  const {actor,state,container}=fixture(t,(_,handle,signal)=>{
    assert.ok(signal instanceof AbortSignal);
    return ready();
  });
  const repository=createHash('sha256').update(JSON.stringify(['loom','https://example.invalid/loom.git'])).digest('hex');
  container.start({labels:{runtime:runtimeDigest,repository}});
  const response=await actor.fetch(job());
  assert.equal(await response.text(),'done');
  assert.deepEqual(computeTiming(response),{computeState:'reused',computePrewarm:false,computeWaitMs:0});
  assert.equal(state.probes,1);
  assert.equal(state.forwarded.length,1);
  assert.deepEqual(state.commands,[]);
  assert.deepEqual(deadlines,[10_000]);
});


const warm=()=>new Request('http://private-compute/prewarm',{method:'POST'});
// https://developers.cloudflare.com/containers/api/durable-object-container/#setinactivitytimeout
// https://developers.cloudflare.com/durable-objects/api/alarms/
test('speculation has one short lease and real traffic promotes it only once',async t=>{
  const {actor,state}=fixture(t,ready);
  assert.equal((await actor.fetch(new Request(warm().url))).status,405);
  assert.equal(state.starts,0);
  const responses=await Promise.all([actor.fetch(warm()),actor.fetch(warm()),actor.fetch(warm())]);
  for(const response of responses) assert.deepEqual(await response.json(),{ok:true,runtimeDigest});
  assert.equal(state.instance,'standard-1');
  assert.equal(state.starts,1);
  assert.deepEqual(state.alarms,[120000]);
  assert.deepEqual(state.timeouts,[120000]);
  assert.deepEqual(state.forwarded,[]);
  await Promise.all([actor.fetch(job()),actor.fetch(job())]);
  await actor.fetch(warm());
  assert.deepEqual(state.alarms,[120000,1200000,1200000]);
  assert.deepEqual(state.timeouts,[120000,1200000]);
  assert.equal(state.forwarded.length,2);
  assert.equal(state.starts,1);
  assert.equal(state.probes,1);
});

test('a real request arriving during prewarm joins startup and keeps the long lease',async t=>{
  const {actor,state}=fixture(t,({probes})=>probes===1?new Response(null,{status:503}):ready());
  const [prewarm,result]=await Promise.all([actor.fetch(warm()),actor.fetch(job())]);
  assert.equal(prewarm.status,200);
  assert.equal(await result.text(),'done');
  assert.equal(state.starts,1);
  assert.equal(state.forwarded.length,1);
  assert.equal(state.alarms.at(-1),1200000);
  assert.equal(state.timeouts.at(-1),1200000);
  const revived=new SourceCompute(actor.ctx,actor.env);
  await revived.fetch(warm());
  assert.deepEqual(state.alarms,[120000,1200000]);
  assert.equal(state.timeouts.at(-1),1200000);
  assert.equal(state.starts,1);
});

test('idle expiration drops the prewarmed session and an unexpected shutdown cannot reuse its port',async t=>{
  const {actor,state,container}=fixture(t,ready);
  await actor.fetch(warm());
  await actor.alarm(); // A queued, stale alarm while a newer one is pending.
  assert.equal(container.running,true);
  state.next=null;
  await actor.alarm();
  assert.equal(container.running,false);
  await actor.fetch(warm());
  await container.destroy();
  await actor.fetch(job());
  assert.equal(state.starts,3);
  assert.equal(state.forwarded.length,1);
  assert.equal(state.forwardedPort,3);
  assert.deepEqual(state.timeouts,[120000,120000,1200000]);
});

test('prewarm cannot bypass configuration validation or keep a failed startup cached',async t=>{
  const {actor,state}=fixture(t,ready);
  actor.env.SOURCE_INCREMENTAL_RETAINED=['invalid'];
  await assert.rejects(actor.fetch(warm()),/Invalid retained builder policy/);
  assert.equal(state.starts,0);
  actor.env.SOURCE_INCREMENTAL_RETAINED=[];
  const load=actor.env.SOURCE_RUNTIME.get;
  actor.env.SOURCE_RUNTIME.get=async()=>null;
  await assert.rejects(actor.fetch(warm()),/runtime archive is missing/);
  actor.env.SOURCE_RUNTIME.get=load;
  await actor.fetch(job());
  assert.equal(state.starts,2);
  assert.equal(state.forwarded.length,1);
  assert.deepEqual(state.alarms,[1200000]);
});

test('a hibernated speculative instance keeps only its remaining lease until real work',async t=>{
  const {actor,state}=fixture(t,ready);
  await actor.fetch(warm());
  state.elapsed+=30000;
  const revived=new SourceCompute(actor.ctx,actor.env);
  await revived.fetch(warm());
  assert.deepEqual(state.timeouts,[120000,90000]);
  assert.deepEqual(state.alarms,[120000]);
  await revived.fetch(job());
  assert.equal(state.starts,1);
  assert.deepEqual(state.timeouts,[120000,90000,1200000]);
  assert.deepEqual(state.alarms,[120000,1200000]);
  state.elapsed+=150000;
  await new SourceCompute(actor.ctx,actor.env).fetch(warm());
  assert.deepEqual(state.alarms,[120000,1200000]);
  assert.equal(state.timeouts.at(-1),1050000);
});

test('an in-flight request survives the alarm and a late failure cannot discard the next session',async t=>{
  const {actor,state,container}=fixture(t,ready);
  const started=Promise.withResolvers(),resume=Promise.withResolvers();
  const getPort=container.getTcpPort.bind(container);
  container.getTcpPort=port=>{
    const {fetch}=getPort(port);
    return {async fetch(request,options) {
      const response=await fetch(request,options);
      if(request instanceof Request) {
        if(state.forwarded.length===1) {
          started.resolve();
          await resume.promise;
          throw Error('late failure');
        }
        if(state.forwarded.length===2) throw Error('early failure');
      }
      return response;
    }};
  };
  const first=actor.fetch(job());
  await started.promise;
  state.next=null;
  await actor.alarm();
  assert.equal(container.running,true);
  assert.equal(state.alarms.at(-1),1200000);
  await assert.rejects(actor.fetch(job()),/early failure/);
  await actor.fetch(job());
  resume.resolve();
  await assert.rejects(first,/late failure/);
  await actor.fetch(job());
  assert.equal(state.forwarded.length,4);
  assert.equal(state.ports,2);
  assert.equal(state.starts,1);
});

test('a change to either repository binding replaces a running server before prewarm',async t=>{
  const {actor,container,state}=fixture(t,ready);
  await actor.fetch(job());
  assert.match(container.labels.repository,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(container.labels),/loom|example/);
  const env={...actor.env};
  for(const [binding,value] of [
    ['SOURCE_REPOSITORY_ID','needle'],
    ['SOURCE_REPOSITORY_REMOTE','https://example.invalid/needle.git']
  ]) {
    const prior=container.labels.repository;
    env[binding]=value;
    const revived=new SourceCompute(actor.ctx,env);
    await revived.fetch(warm());
    assert.notEqual(container.labels.repository,prior);
    assert.equal(state.alarms.at(-1),120000);
    assert.equal(state.timeouts.at(-1),120000);
    await revived.fetch(job());
    await new SourceCompute(actor.ctx,env).fetch(job());
  }
  assert.equal(state.starts,3);
  assert.equal(state.forwarded.length,5);
});

test('revival retries two failed tunnels before replacing an otherwise healthy server',async t=>{
  const {actor,state}=fixture(t,({probes},handle,signal)=>{
    if(probes===2) {
      assert.ok(signal instanceof AbortSignal);
      throw Error('Refused');
    }
    if(probes===3||probes===4) assert.ok(signal instanceof AbortSignal);
    return probes===3?new Response(null,{status:503}):ready();
  });
  await actor.fetch(warm());
  await new SourceCompute(actor.ctx,actor.env).fetch(job());
  assert.equal(state.starts,1);
  assert.deepEqual(state.waits,[250,250]);
  assert.equal(state.forwarded.length,1);
  assert.equal(state.forwardedPort,4);
});

test('a persistently wrong runtime on revival gets one clean replacement before forwarding',async t=>{
  const {actor,state}=fixture(t,({probes})=>
    probes>1&&probes<5?Response.json({runtimeDigest:'b'.repeat(64)}):ready());
  await actor.fetch(warm());
  await new SourceCompute(actor.ctx,actor.env).fetch(job());
  assert.equal(state.starts,2);
  assert.deepEqual(state.waits,[250,250]);
  assert.equal(state.forwarded.length,1);
  assert.equal(state.forwardedPort,5);
});

test('joining a prewarm counts only the remaining wait and does not repeat startup on later jobs',async t=>{
  const loading=Promise.withResolvers(),resume=Promise.withResolvers();
  const {actor,state}=fixture(t,async()=>{
    loading.resolve();
    await resume.promise;
    return ready();
  });
  const pending=actor.fetch(warm());
  await loading.promise;
  state.elapsed+=3000;
  const first=actor.fetch(job());
  state.elapsed+=800;
  resume.resolve();
  assert.deepEqual(computeTiming(await pending),{});
  assert.deepEqual(computeTiming(await first),{
    computeState:'join',computePrewarm:true,computeWaitMs:800,computeStartupMs:3800
  });
  assert.deepEqual(computeTiming(await actor.fetch(job())),{
    computeState:'ready',computePrewarm:false,computeWaitMs:0
  });
  assert.equal(state.starts,1);
});

test('completed prewarm hides startup even if the first job still takes time',async t=>{
  const {actor,state,container}=fixture(t,({elapsed})=>elapsed<1000?new Response(null,{status:503}):ready());
  const getPort=container.getTcpPort.bind(container);
  container.getTcpPort=port=>{
    const {fetch}=getPort(port);
    return {async fetch(input,options) {
      const response=await fetch(input,options);
      if(input instanceof Request) state.elapsed+=300;
      return response;
    }};
  };
  await actor.fetch(warm());
  state.elapsed+=50;
  const first=await actor.fetch(job());
  assert.deepEqual(computeTiming(first),{
    computeState:'ready',computePrewarm:true,computeWaitMs:0,computeStartupMs:1000
  });
  assert.equal(await first.text(),'done');
  assert.equal(state.elapsed,1350);
  for(const [path,method] of [['git','POST'],['jobs/loom/build','POST'],['jobs/loom','DELETE']]) {
    const response=await actor.fetch(new Request('http://private-compute/'+path,{method}));
    assert.deepEqual(computeTiming(response),{});
  }
});

test('compute timing is optional and bounded and preserves the job response',()=>{
  const response=Response.json({id:'sample'},{
    status:201,headers:{'X-Turnkey-Compute-Timing':'untrusted','Cache-Control':'no-store'}
  });
  const timing={computeState:'cold',computePrewarm:false,computeWaitMs:81,computeStartupMs:80};
  const result=withComputeTiming(response,timing);
  assert.deepEqual(computeTiming(result),timing);
  assert.equal(result.status,201);
  assert.equal(result.headers.get('Cache-Control'),'no-store');
  assert.equal(result.headers.get('Content-Type'),'application/json');
  assert.deepEqual(computeTiming(new Response()),{});
  for(const value of ['untrusted','v2;cold;0;0;0','v1;unknown;1;1','v1;join;2;1','v1;join;0;-1',
    'v1;join;0;3600001','v1;join;0;3;9999999','v1;ready;0;1;2','v1;cold;0;0','v1;reused;0;1;1',
    'v1;ready;0;1;extra','v1;ready;0;1,v1;ready;0;1']) {
    assert.deepEqual(computeTiming(new Response(null,{headers:{'X-Turnkey-Compute-Timing':value}})),{});
  }
  return result.json().then(body=>assert.deepEqual(body,{id:'sample'}));
});

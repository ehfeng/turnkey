import assert from 'node:assert/strict';
import test from 'node:test';
import {SourceCompute} from '../server/source-container.mjs';

const runtimeDigest='a'.repeat(64);
const ready=()=>Response.json({runtimeDigest});
const job=()=>new Request('http://private-compute/jobs/loom',{method:'POST',body:'start'});

function fixture(t,health,serverOutput=new Promise(()=>{})) {
  const state={elapsed:0,probes:0,starts:0,ports:0,commands:[],forwarded:[],waits:[]};
  t.mock.method(globalThis,'setTimeout',(callback,delay)=>{
    state.elapsed+=delay;
    state.waits.push(delay);
    queueMicrotask(callback);
  });
  // https://developers.cloudflare.com/containers/api/durable-object-container/#gettcpport
  // GET /health is served by Turnkey's source-compute-node.mjs.
  const container={
    running:false,
    start({labels}){this.running=true;this.labels=labels;state.starts++;},
    async inspect(){return {labels:this.labels};},
    async setInactivityTimeout(){},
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
  const actor=new SourceCompute({container,storage:{async setAlarm(){}}},{
    SOURCE_RUNTIME_SHA256:runtimeDigest,SOURCE_REPOSITORY_ID:'loom',
    SOURCE_REPOSITORY_REMOTE:'https://example.invalid/loom.git',
    SOURCE_RUNTIME:{get:async()=>new Response('archive')},
  });
  return {actor,state,container};
}

test('cold startup can take twelve seconds without reinstalling or replaying queued jobs',async t=>{
  let canceled=0;
  const {actor,state}=fixture(t,({elapsed})=>elapsed>=12000?ready():
    new Response(new ReadableStream({cancel(){canceled++;}}),{status:503}));
  const jobs=[job(),job()];
  const results=await Promise.all(jobs.map(input=>actor.fetch(input)));
  assert.deepEqual(await Promise.all(results.map(r=>r.text())),['done','done']);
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

test('a busy, running compiler has no cold probe deadline',async t=>{
  const {actor,state,container}=fixture(t,(_,handle,signal)=>{
    assert.equal(signal,undefined);
    return ready();
  });
  container.start({labels:{runtime:runtimeDigest}});
  assert.equal(await (await actor.fetch(job())).text(),'done');
  assert.equal(state.probes,1);
  assert.equal(state.forwarded.length,1);
  assert.deepEqual(state.commands,[]);
});

import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setImmediate} from 'node:timers/promises';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {prepareSourceStill} from '../server/authoring-still.mjs';
import {createSourceComputeServer} from '../server/source-compute-node.mjs';
import {digest,dispatch,remote,repositoryId,runtimeDigest} from './fixtures/asset-transfer.mjs';

function mockBrowser(t) {
  const events=[];
  t.mock.method(chromium,'launch',async options=>{
    events.push('launch');
    assert.equal(options.chromiumSandbox,true);
    assert.deepEqual(Object.keys(options.env).sort(),['LANG','PATH']);
    return {
      async newContext({serviceWorkers,acceptDownloads}) {
        assert.equal(serviceWorkers,'block');
        assert.equal(acceptDownloads,false);
        return {
          async route(pattern,handler) {
            events.push('route');
            assert.equal(pattern,'**/*');
            const blocked=await handler({request:()=>({url:()=> 'https://example.invalid/index.html'}),abort:()=>true});
            assert.equal(blocked,true);
          },
          async newPage() {
            events.push('blank');
            return {async goto(url){events.push(new URL(url).search);},async waitForFunction(){
              return {jsonValue:async()=>'/9j/fixture'};
            }};
          }
        };
      },
      async close(){events.push('close');}
    };
  });
  return events;
}

test('a prepared browser stays blank until capture, serves one camera, and closes once',async t=>{
  const events=mockBrowser(t);
  const still=prepareSourceStill();
  await setImmediate();
  assert.deepEqual(events,['launch','blank']);
  const capture=still.capture(new Map(),'loft',90);
  await assert.rejects(still.capture(new Map()),/already used/);
  assert.equal((await capture).data,'/9j/fixture');
  await still.close();
  assert.deepEqual(events,['launch','blank','route','?still=1&scope=room%2Floft&orbitDeg=90','close']);
});

test('abandoning a pending launch closes its browser without navigating',async t=>{
  const events=mockBrowser(t);
  const still=prepareSourceStill();
  await Promise.all([still.close(),still.close()]);
  assert.deepEqual(events,['launch','blank','close']);
  await assert.rejects(still.capture(new Map()),/closed/);
});

test('a failed launch cannot reject an unrelated build or leak a partial browser',async t=>{
  const failure=Error('context failed');
  let closed=0;
  t.mock.method(chromium,'launch',async()=>({
    newContext:async()=>{throw failure;},close:async()=>closed++
  }));
  const still=prepareSourceStill();
  await setImmediate();
  assert.equal(closed,1);
  await assert.rejects(still.capture(new Map()),failure);
  await still.close();
  assert.equal(closed,1);
});

test('only a validated render job launches before transfer and it closes on bad input or deletion',async t=>{
  const events=mockBrowser(t);
  const server=createSourceComputeServer({remotes:{[repositoryId]:remote},runtimeDigest});
  t.after(()=>server.close());
  const request=(path,body,method='POST')=>dispatch(server,new Request('http://fixture'+path,{
    method,body:body===undefined?undefined:JSON.stringify(body)
  }));
  const job=()=>'/jobs/'+randomUUID();
  const plain=job(),cold=job(),aborted=job();
  const input={repositoryId,cacheOwner:digest('author'),renderOutputId:digest('scene')};
  assert.equal((await request(plain,{repositoryId})).status,201);
  assert.equal((await request(plain,undefined,'DELETE')).status,200);
  assert.equal((await request(job(),{...input,cacheOwner:'bad'})).status,400);
  await setImmediate();
  assert.deepEqual(events,[]);
  assert.equal((await request(cold,input)).status,201);
  await setImmediate();
  assert.deepEqual(events,['launch','blank']);
  const bad=await request(cold+'/assets/'+digest('expected'),'replacement','PUT');
  assert.equal(bad.ok,false);
  assert.deepEqual(events,['launch','blank','close']);
  assert.equal((await request(aborted,input)).status,201);
  assert.equal((await request(aborted,undefined,'DELETE')).status,200);
  assert.deepEqual(events,['launch','blank','close','launch','blank','close']);
});

test('an unsuccessful checkout only prepares a browser for a requested still and always closes it',async t=>{
  const events=mockBrowser(t);
  const server=createSourceComputeServer({remotes:{[repositoryId]:remote},runtimeDigest});
  t.after(()=>server.close());
  for(const includeStill of [false,true]) {
    const url='http://fixture/jobs/'+randomUUID();
    const post=(path,input)=>dispatch(server,new Request(path,{method:'POST',body:JSON.stringify(input)}));
    assert.equal((await post(url,{repositoryId})).status,201);
    // Invalid commit fails before any Git or network operation.
    const result=await post(url+'/build',{repositoryId,remote,commit:'invalid',view:{includeStill}});
    assert.equal((await result.json()).status,'failed');
    await dispatch(server,new Request(url,{method:'DELETE'}));
    await setImmediate();
    assert.deepEqual(events,includeStill?['launch','blank','close']:[]);
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {createCloudflareSourceHost} from '../server/source-cloudflare.mjs';
import {digest,remote,repositoryId,runtimeDigest} from './fixtures/asset-transfer.mjs';

const projectId='orchard',commit='c'.repeat(40),hash=digest('tile');
const files=Object.fromEntries(['index.html','scene.json','viewer.css','viewer.js'].map(name=>[name,digest(name)]));
const outputId=digest(JSON.stringify(files));
const state={model:{meshes:[{id:'tile',assetRevision:hash,roomId:'atrium'}]}};

function fixture(mode,{checkoutBaseline=false,baselineCommit}={}) {
  const model=baselineCommit===undefined ? state : {...state,importProvenance:{sourceBindings:{baselineCommit}}};
  const events=[],upload=Promise.withResolvers(),checkout=Promise.withResolvers(),revoked=Promise.withResolvers();
  const repo={
    info:async()=>({id:repositoryId,remote}),
    async createToken(scope,duration) {
      assert.deepEqual([scope,duration],['read',300]);
      events.push('mint');
      return {id:'temporary',plaintext:'fixture'};
    },
    async revokeToken(id) {
      assert.equal(id,'temporary');
      events.push('revoke');
      revoked.resolve();
      if(mode==='revoke failure') throw Error('revoke failure');
    },
  };
  const retained={info:()=>true,async get(sha,options) {
    assert.equal(sha,hash);
    if(options?.headOnly) {events.push('head');return {};}
    return {body:new Response('tile').body};
  }};
  const compute={async fetch(request) {
    const [,prefix,id,action]=new URL(request.url).pathname.split('/');
    assert.equal(prefix,'jobs');
    if(request.method==='DELETE') {events.push('delete');return Response.json({id});}
    if(action==='assets') {
      events.push('upload');
      upload.resolve();
      if(mode==='upload failure') return new Response('upload failure',{status:500});
      // A serial implementation deadlocks here. Check revocation while PUT is
      // still in flight, without relying on host speed or an elapsed timeout.
      if(mode!=='legacy') await revoked.promise;
      assert.equal(await request.text(),'tile');
      events.push('uploaded');
      return Response.json({sha:hash});
    }
    const body=await request.json();
    assert.equal(body.repositoryId,repositoryId);
    assert.equal(body.cacheOwner,digest(JSON.stringify([projectId,'member'])));
    if(!action) {
      assert.equal(body.checkoutCommit,commit);
      assert.equal(body.runtimeDigest,runtimeDigest);
      assert.equal(body.token,undefined);
      if(mode==='legacy') return Response.json({id});
      return Response.json({id,runtimeDigest,checkoutCommit:mode==='wrong pin'?'b'.repeat(40):commit,
        missingAssets:mode==='warm'?[]:[hash]});
    }
    assert.equal(body.commit,commit);
    assert.equal(body.remote,remote);
    if(action==='checkout') {
      assert.equal(body.baselineCommit,checkoutBaseline?baselineCommit:undefined);
      assert.equal(body.token,'fixture');
      assert.equal(body.state,undefined);
      events.push('checkout');
      await upload.promise;
      await checkout.promise;
      if(mode==='git failure') return Response.json({status:'failed',diagnostics:['git failure']});
      return Response.json({id,commit,runtimeDigest:mode==='wrong receipt'?digest('old'):runtimeDigest});
    }
    assert.equal(action,'build');
    events.push('build');
    assert.deepEqual(body.state,model);
    assert.equal(body.baselineCommit,undefined);
    if(mode==='legacy'||mode==='warm') {
      assert.equal(body.token,'fixture');
      assert.equal(body.prepared,undefined);
    } else {
      assert.equal(body.prepared,true);
      assert.equal(body.token,undefined);
    }
    return Response.json({status:'ready',runtimeDigest,outputId,manifest:{files}});
  }};
  const host=createCloudflareSourceHost({projectId,artifacts:{get:async()=>repo},name:'model',id:repositoryId,initialCommit:commit,checkoutBaseline,
    runtimeDigest,compute,bucket:{head:async()=>true,put(){}},retained,previewOrigin:'https://preview.invalid',previewSecret:'z'.repeat(48)});
  const build=host.build({projectId,sourceCommit:commit,state:model,cacheOwner:'member',cleanBuild:mode==='clean inventory'});
  return {build,events,upload,checkout};
}

test('cold checkout overlaps PUT and releases its read token before inputs finish',async t=>{
  const logs=[];
  t.mock.method(console,'info',entry=>logs.push(entry));
  const {build,events,upload,checkout}=fixture();
  await upload.promise;
  checkout.resolve();
  assert.equal((await build).outputId,outputId);
  assert.equal(logs.length,1);
  assert.equal(logs[0].parallel,true);
  for(const key of ['checkoutMs','uploadMs','buildMs']) assert.ok(Number.isSafeInteger(logs[0][key]));
  assert.deepEqual(events.slice(0,3).sort(),['checkout','mint','upload']);
  assert.deepEqual(events.slice(3),['revoke','uploaded','build','delete']);
});

test('only configured checkouts receive a valid baseline and still require the exact commit receipt',async()=>{
  for(const checkoutBaseline of [true,false]) {
    const {build,checkout}=fixture('cold',{checkoutBaseline,baselineCommit:'b'.repeat(40)});
    checkout.resolve();
    assert.equal((await build).outputId,outputId);
  }
  const {build,events}=fixture('cold',{checkoutBaseline:true,baselineCommit:'main'});
  await assert.rejects(build,/Invalid checkout baseline/);
  assert.deepEqual(events,['delete']);
});

test('legacy replies and fully restored inputs use a single, credentialed build',async()=>{
  for(const mode of ['legacy','warm']) {
    const {build,events}=fixture(mode);
    assert.equal((await build).outputId,outputId);
    assert.deepEqual(events,[...(mode==='legacy'?['upload','uploaded']:['head']),'mint','build','revoke','delete']);
  }
});

test('a mismatched checkout offer receives no credentials or data',async()=>{
  const {build,events}=fixture('wrong pin');
  await assert.rejects(build,/invalid checkout binding/);
  assert.deepEqual(events,['delete']);
});

test('negotiating Git cannot authorize any retained input reuse in a clean build',async()=>{
  const {build,events}=fixture('clean inventory');
  await assert.rejects(build,/invalid input inventory/);
  assert.deepEqual(events,['delete']);
});

test('upload, Git, receipt or revocation failures drain both operations before cleanup and skip compile',async t=>{
  const logs=[];
  t.mock.method(console,'info',entry=>logs.push(entry));
  for(const mode of ['upload failure','git failure','wrong receipt','revoke failure']) {
    const {build,events,upload,checkout}=fixture(mode);
    await upload.promise;
    assert.ok(!events.includes('delete'));
    checkout.resolve();
    if(mode==='git failure') assert.deepEqual(await build,{status:'failed',diagnostics:[mode]});
    else await assert.rejects(build,mode==='wrong receipt'?/did not prepare/:new RegExp(mode));
    const entry=logs.pop();
    assert.equal(entry.outcome,mode==='git failure'?'failed':'error');
    assert.equal(entry.buildMs,undefined);
    assert.ok(!JSON.stringify(entry).includes(mode));
    assert.deepEqual(events.slice(3),mode==='upload failure'?['revoke','delete']:['revoke','uploaded','delete']);
  }
});

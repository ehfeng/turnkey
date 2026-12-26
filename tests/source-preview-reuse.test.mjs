import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createSourceWorkingCopies} from '../server/source-working-copies.mjs';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const owner={actor:'editor'};
const guest={actor:'guest'};
const jpeg={includeStill:true};
const camera={roomId:'observatory',orbitDeg:45,includeStill:true};

function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const sql={exec:(q,...params)=>db.prepare(q).all(...params)};
  const state={model:{schemaVersion:1,levels:[{id:'deck',name:'Deck',elevationMm:0}],
    rooms:['observatory','walkway'].map((id,i)=>({id,name:id,levelId:'deck',
      polygonMm:[[4000*i,0],[4000*i+3500,0],[4000*i+3500,3000],[4000*i,3000]]})),walls:[],openings:[]},
    design:{schemaVersion:1,geometryRevision:'one',instances:[]}};
  const calls={build:[],render:[],verify:[]};
  const outputs=new Map();
  const action={build:null,render:null,verify:null};
  let serial=0;
  function connect({projectId='dock',repositoryId='ridge',runtimeDigest=digest('pinned'),draftDetail,
    verify=true,previewInputScope,inputs=state,logSourcePerformance=false}={}) {
    const store={projectId,listBranches:()=>[{name:'main',headRevisionId:'base'}],
      getRevision:()=>({id:'base',completeness:'complete',state:inputs})};
    const source=createSourceWorkingCopies({
      store,sql,transaction:fn=>fn(),repository:{id:repositoryId,initialCommit:'a'.repeat(40)},
      runtimeDigest,logSourcePerformance,shareUnrenderedPreviews:true,roomDrafts:true,draftDetail,previewInputScope,
      ...(verify?{async verifyRetainedPreview(input) {
        calls.verify.push(input);
        if(action.verify) return action.verify(input);
        return outputs.get(input.outputId)===input.sceneFingerprint;
      }}:{}),
      async build(input) {
        calls.build.push(input);
        const {state,sourceCommit,draftPreview,view,cleanBuild}=input;
        const room=draftPreview&&!cleanBuild&&view.roomId;
        const outputId=digest([state,sourceCommit,runtimeDigest,room,draftDetail]);
        const sceneFingerprint=digest([outputId,'scene']);
        const result={status:'ready',outputId,viewerUrl:'/fixture/'+outputId,sceneFingerprint,runtimeDigest,
          ...(room?{draftRoomId:room}:{}),draftPreview,renderWarnings:[{message:'Render notice'}],
          ...(draftPreview?{diagnostics:[{message:'Draft issue'}]}:{strictValidated:true})};
        outputs.set(outputId,sceneFingerprint);
        return action.build?await action.build(input,result):result;
      },
      async renderStill(input) {
        calls.render.push(input);
        if(action.render) return action.render(input);
        return {mimeType:'image/jpeg',width:32,height:24,data:Buffer.from(JSON.stringify(input)).toString('base64')};
      }
    });
    const open=async(ctx=owner)=>{
      const {workingCopyId,draftVersion}=await source.open({branch:'main',fromRevisionId:'base',operationId:'open-'+ ++serial},ctx);
      return {workingCopyId,draftVersion};
    };
    const preview=async(view=jpeg,ctx=owner,draft)=>source.preview({...draft??await open(ctx),view},ctx);
    return {source,open,preview};
  }
  return {calls,sql,connect,action,state,outputs};
}

test('preview telemetry measures current work, including shared work, without replaying profiles',async t=>{
  const events=[];
  t.mock.method(console,'info',entry=>events.push(entry));
  const {connect,action}=fixture(t);
  const {open,preview}=connect({logSourcePerformance:true});
  const draft=await open();
  action.build=(_input,result)=>({...result,profile:{elapsedMs:123456789,private:'private-string'}});
  const [first,second]=await Promise.all([preview(camera,owner,draft),preview(camera,owner,draft)]);
  assert.deepEqual(first,second);
  assert.deepEqual(await preview(camera,owner,draft),first);
  await preview(camera);
  await preview({...camera,orbitDeg:90});
  assert.deepEqual(events.slice(0,2).map(e=>[e.scene,e.still]).sort(),[['build','render'],['join','join']]);
  assert.deepEqual(events.slice(2).map(e=>[e.scene,e.still]),[['cache','cache'],['draft','draft'],['draft','render']]);
  for(const e of events) {
    assert.equal(e.event,'source_preview');
    assert.equal(e.mode,'preview');
    assert.equal(e.roomDraft,true);
    assert.equal(e.outcome,'ready');
    assert.ok(Number.isSafeInteger(e.durationMs) && e.durationMs>=0 && e.durationMs<=3600000);
    assert.equal(Object.hasOwn(e,'renderMs'),e.still==='render');
  }
  for(const value of ['private-string','123456789',owner.actor,camera.roomId,draft.workingCopyId,first.outputId,first.still.data])
    assert.ok(!JSON.stringify(events).includes(value));
  await connect().preview(camera);
  assert.equal(events.length,5);
});

test('owner-bound scenes and exact camera images survive a coordinator restart with fresh preview IDs',async t=>{
  const {connect,calls}=fixture(t);
  const initial=await connect().preview(camera);
  const {preview,open}=connect();
  const second=await open();
  const repeated=await preview(camera,owner,second);
  assert.equal(repeated.outputId,initial.outputId);
  assert.equal(repeated.viewerUrl,initial.viewerUrl);
  assert.notEqual(repeated.previewId,initial.previewId);
  assert.equal(repeated.draftRoomId,camera.roomId);
  assert.equal(repeated.draftVersion,second.draftVersion);
  assert.deepEqual(repeated.still,initial.still);
  assert.deepEqual(repeated.renderWarnings,initial.renderWarnings);
  assert.deepEqual(repeated.diagnostics,initial.diagnostics);
  assert.equal(repeated.strictValidated,undefined);
  assert.deepEqual(repeated.profile,{reusedBuildFrom:'draft',reusedStill:true});
  assert.deepEqual(calls.verify,[{outputId:initial.outputId,sceneFingerprint:initial.sceneFingerprint}]);
  assert.equal((await preview(camera,owner,second)).previewId,repeated.previewId);
  assert.equal(calls.verify.length,1);
  const changed=await preview({...camera,orbitDeg:90});
  assert.equal(changed.outputId,initial.outputId);
  assert.notDeepEqual(changed.still,initial.still);
  assert.equal(changed.profile.reusedBuildFrom,'draft');
  assert.equal(changed.profile.reusedStill,undefined);
  assert.equal(calls.build.length,1);
  assert.equal(calls.render.length,2);
});

test('authorization precedes reuse and the project, repository, source, state, detail and runtime must match',async t=>{
  const {connect,calls,state}=fixture(t);
  const f=connect();
  const own=await f.open();
  await f.preview(camera,owner,own);
  await assert.rejects(f.preview(camera,guest,own),e=>e.code==='working_copy_not_found');
  assert.equal(calls.verify.length,0);
  await f.preview(camera,guest);
  await f.preview({...camera,roomId:'walkway'});
  await f.preview(jpeg);
  const changed=structuredClone(state);
  changed.design.geometryRevision='changed';
  for(const option of [
    {projectId:'grove'},{repositoryId:'horizon'},{runtimeDigest:digest('replacement')},
    {draftDetail:{lamp:{maxTextureSize:64}}},{inputs:changed},{verify:false}
  ]) await connect(option).preview(camera);
  assert.equal(calls.build.length,10);
  assert.equal(calls.render.length,10);
  assert.equal(calls.verify.length,0);
});

test('a changed or unavailable project registry cannot reuse a private scene or JPEG',async t=>{
  const {connect,calls}=fixture(t);
  const hash=digest('asset'),lookups=[];
  let registry=[[hash,32768]];
  const {preview}=connect({previewInputScope({state,draftRoomId}) {
    lookups.push([state.source.repositoryId,draftRoomId]);
    if(registry instanceof Error) throw registry;
    return registry;
  }});
  await preview(camera);
  assert.equal((await preview(camera)).profile.reusedStill,true);
  for(registry of [[],[[hash,100]],null,null,Error('metadata unavailable')]) {
    const result=await preview(camera);
    assert.equal(result.profile?.reusedBuildFrom,undefined);
    assert.equal(result.profile?.reusedStill,undefined);
  }
  assert.deepEqual(lookups,Array(7).fill(['ridge',camera.roomId]));
  assert.equal(calls.verify.length,1);
  assert.equal(calls.build.length,6);
  assert.equal(calls.render.length,6);
});

test('simultaneous independent drafts share work without sharing the source preview ID',async t=>{
  const {connect,calls,action}=fixture(t);
  const {preview}=connect();
  const started=Promise.withResolvers(),complete=Promise.withResolvers();
  action.build=async(_,result)=>{started.resolve();await complete.promise;return result;};
  const first=preview();
  await started.promise;
  const others=[preview(),preview()];
  complete.resolve();
  const all=await Promise.all([first,...others]);
  assert.equal(new Set(all.map(r=>r.previewId)).size,3);
  assert.equal(new Set(all.map(r=>r.outputId)).size,1);
  assert.equal(calls.build.length,1);
  assert.equal(calls.render.length,1);
});

test('missing or unverifiable inventory falls back without promoting stale pixels',async t=>{
  const {connect,calls,action,outputs}=fixture(t);
  const {preview}=connect();
  await preview();
  for(const failure of [()=>false,()=>{throw Error('storage offline');},()=>({verified:true})]) {
    action.verify=failure;
    const result=await preview();
    assert.equal(result.profile?.reusedStill,undefined);
  }
  action.verify=null;
  outputs.clear();
  await preview();
  assert.equal(calls.build.length,5);
  assert.equal(calls.render.length,5);
});

test('a rejected rebuild and a mismatched runtime receipt cannot prime other drafts',async t=>{
  const {connect,calls,sql,action}=fixture(t);
  const {open,preview}=connect();
  const first=await open();
  await preview(camera,owner,first);
  sql.exec('INSERT INTO source_reports VALUES(?,?,?,?,?)','dock',first.workingCopyId,0,'bad',
    JSON.stringify({rebuildMismatch:true}));
  action.build=(_,result)=>({...result,runtimeDigest:digest('unrecognized')});
  await preview(camera);
  action.build=null;
  await preview(camera);
  assert.equal(calls.verify.length,0);
  assert.equal(calls.build.length,3);
  assert.equal(calls.render.length,3);
});

test('reused room drafts disclose reduced detail and omit old performance timings',async t=>{
  const {connect,action}=fixture(t);
  const {preview}=connect();
  const detail={assets:2,sourceBytes:6000,previewBytes:1050};
  action.build=(_,result)=>({...result,profile:{elapsedMs:22,geometry:{detail:{...detail,elapsedMs:10}}}});
  await preview(camera);
  const repeated=await preview(camera);
  assert.deepEqual(repeated.profile,{reusedBuildFrom:'draft',reusedStill:true,geometry:{detail}});
});

test('modified JPEG or scene evidence cannot be served through the index',async t=>{
  const {connect,calls,sql}=fixture(t);
  const {preview}=connect();
  await preview();
  sql.exec("UPDATE source_builds SET result=json_set(result,'$.still.data','replaced') WHERE json_extract(result,'$.still') IS NOT NULL");
  const next=await preview();
  assert.notEqual(next.still.data,'replaced');
  assert.equal(calls.build.length,1);
  assert.equal(calls.render.length,2);
  sql.exec("UPDATE source_builds SET result=json_set(result,'$.viewerUrl','https://example.invalid/tampered')");
  assert.match((await preview()).viewerUrl,/^\/fixture\//);
  assert.equal(calls.build.length,2);
  assert.equal(calls.render.length,3);
});

test('only finished previews participate, clean requests and strict checks never use the draft index',async t=>{
  const {connect,calls,action}=fixture(t);
  const {source,preview,open}=connect();
  action.build=()=>({status:'failed'});
  assert.equal((await preview()).status,'failed');
  action.build=null;
  action.render=()=>{throw Error('Capture unavailable');};
  assert.equal((await preview()).status,'failed');
  action.render=null;
  const next=await preview();
  assert.equal(next.profile.reusedBuildFrom,'draft');
  assert.equal(next.profile.reusedStill,undefined);
  const draft=await open();
  await preview({},owner,draft);
  await source.preview(draft,owner,false);
  await preview({cleanBuild:true},owner,draft);
  await preview({cleanBuild:true},owner,draft);
  assert.deepEqual(calls.build.map(i=>[i.draftPreview,i.cleanBuild]),[
    [true,false],[true,false],[false,false],[true,true],[true,true]
  ]);
});

test('the cross-draft index evicts old pointers without deleting previously authorized previews',async t=>{
  const {connect,calls,sql}=fixture(t);
  const {open,preview}=connect();
  const first=await open(),initial=await preview(camera,owner,first);
  for(let orbitDeg=80;orbitDeg<214;orbitDeg++) await preview({...camera,orbitDeg});
  assert.equal(sql.exec('SELECT count(*) AS n FROM source_preview_reuse')[0].n,128);
  assert.equal((await preview(camera,owner,first)).previewId,initial.previewId);
  const count=calls.render.length;
  await preview(camera);
  assert.equal(calls.render.length,count+1);
});

test('only a split still requests early preparation while storing the unrendered scene',async t=>{
  const {connect,calls}=fixture(t);
  const {preview}=connect();
  await preview({});
  await preview(camera);
  await preview({...camera,cleanBuild:true});
  assert.deepEqual(calls.build.map(b=>b.prepareStill),[undefined,true,undefined]);
  assert.equal(calls.build[1].view.includeStill,undefined);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createProjectStore } from '../server/project-store.mjs';
import { createArtifactsGitWorker, createGitSourceRepository } from '../server/source-git-node.mjs';
import { createArtifactsSourceRepository } from '../server/source-artifacts.mjs';
import { createCloudflareSourceHost } from '../server/source-cloudflare.mjs';
import { createSourceWorkingCopies,guardSourcePublication } from '../server/source-working-copies.mjs';
import { createProjectService, handleProjectRequest } from '../server/project-api.mjs';
import { handleProjectMcpRequest } from '../server/project-mcp.mjs';
import { reviewDesignChanges } from '../shared/revision-annotation.mjs';

async function fixture(t,buildExtras=()=>({}),runtimeDigest,sourceOptions={}) {
  const dir=await mkdtemp(join(tmpdir(),'turnkey-source-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const git=args=>execFileSync('git',args,{cwd:dir,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git(['init','-b','main']);
  await mkdir(join(dir,'design'));
  await writeFile(join(dir,'design','vessel.mjs'),'export const segments = 12;\n');
  git(['add','design']);
  git(['-c','user.name=fixture','-c','user.email=fixture@example.test','commit','-m','fixture']);
  const repository=createGitSourceRepository({directory:join(dir,'.git'),id:'moss',initialCommit:git(['rev-parse','HEAD']),entrypoints:['design/vessel.mjs']});
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const sql={exec:(q,...p)=>db.prepare(q).all(...p)};
  let depth=0;
  function transaction(fn) {
    const s='s'+(depth++);
    db.exec('SAVEPOINT '+s);
    try {const value=fn();db.exec('RELEASE '+s);return value;}
    catch(error){db.exec('ROLLBACK TO '+s);db.exec('RELEASE '+s);throw error;}
    finally{depth--;}
  }
  let source;
  const store=createProjectStore({projectId:'moss',sql,transaction,validateState:(s,p,c)=>guardSourcePublication(source,s,p,c)});
  const base=store.initializeProject({branch:'main',operationId:'init',actor:'owner',state:{
    model:{schemaVersion:1,levels:[{id:'loft',name:'Loft',elevationMm:0}],rooms:[
      {id:'observatory',name:'Observatory',levelId:'loft',polygonMm:[[0,0],[4000,0],[0,4000]]},
      {id:'annex',name:'Annex',levelId:'loft',polygonMm:[[5000,0],[9000,0],[5000,4000]]}
    ],walls:[],openings:[]},
    boards:{},viewer:{},design:{schemaVersion:1,geometryRevision:'fixture',instances:[]}
  }}).revisionId;
  source=createSourceWorkingCopies({store,sql,transaction,repository,runtimeDigest,...sourceOptions,async build({sourceCommit,state,workingCopyId,draftPreview,view,cacheOwner,cleanBuild,deferValidation,continuationId,skipHandoff}) {
    const bytes=await repository.read(sourceCommit,'design/vessel.mjs');
    if(bytes.toString().includes('broken')) return {status:'failed',diagnostics:['vessel syntax error']};
    const outputId=createHash('sha256').update(bytes).update(JSON.stringify(state)).digest('hex');
    return {status:'ready',outputId,viewerUrl:'/source-previews/'+outputId,roomFingerprints:{observatory:createHash('sha256').update(bytes).digest('hex')},...await buildExtras(workingCopyId,draftPreview,view,{cacheOwner,cleanBuild,state,deferValidation,continuationId,skipHandoff})};
  }});
  const service=createProjectService({store,authorize:(req)=>({actor:req.headers.get('x-user')}),sourceAuthoring:source});
  const call=async(name,input,user='owner')=>{
    const req=new Request('http://localhost/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','x-user':user},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{projectId:'moss',...input}}})});
    const {result,error}=await (await handleProjectMcpRequest(req,service)).json();
    if(error || result?.isError) throw Object.assign(new Error(JSON.stringify(error??result.structuredContent)),{details:result?.structuredContent?.error});
    return result.structuredContent;
  };
  const http = (name,input,user='owner') => handleProjectRequest(new Request('http://localhost/api/projects/moss/tools/'+name,{
    method:'POST',headers:{'Content-Type':'application/json','x-user':user},body:JSON.stringify(input),
  }),service);
  async function accept(draft,operationId) {
    const {workingCopyId,draftVersion,baseRevisionId}=draft;
    const report=await call('review_working_copy',{workingCopyId,draftVersion});
    const input={workingCopyId,expectedDraftVersion:draftVersion,expectedHeadRevisionId:baseRevisionId,reportId:report.reportId,
      intent:'Review the vessel form',summaries:[...report.roomIds,...report.shared?[null]:[]].map(roomId=>({roomId,text:'Changed the reviewed design.'})),operationId};
    const receipt=await call('commit_working_copy',input);
    assert.deepEqual(await call('commit_working_copy',input),receipt);
    return receipt;
  }
  return {call,http,base,source,store,repository,accept,sql,transaction,dir,git};
}

test('working copy opens and component reads select only the pinned inputs they need',async t=>{
  const {call,http,base,store}=await fixture(t);
  const read=t.mock.method(store,'getRevision');
  const {workingCopyId}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const kinds=()=>read.mock.calls.map(({arguments:[,options]})=>options?.kinds);
  assert.deepEqual(kinds(),[['source','importProvenance']]);
  read.mock.resetCalls();
  const input=(draftVersion,component)=>call('read_working_input',{workingCopyId,draftVersion,component});
  const model=await input(0,'model');
  assert.equal(model.value.rooms[0].id,'observatory');
  assert.equal(model.value.placementValidationVersion,1);
  assert.equal((await input(0,'catalog')).value,null);
  assert.deepEqual(kinds(),[['model'],['catalog']]);
  const catalog={assets:[{id:'cabinet'}]};
  const changed=await http('set_working_inputs',{workingCopyId,expectedDraftVersion:0,components:{catalog},operationId:'catalog'});
  assert.equal(changed.status,200);
  read.mock.resetCalls();
  assert.deepEqual((await input(1,'catalog')).value,catalog);
  assert.equal(read.mock.callCount(),0);
});

test('a newly committed open hints private compute without delaying or breaking MCP work',async t=>{
  const tasks=[],pending=Promise.withResolvers();
  let hints=0;
  const {call,base}=await fixture(t,undefined,undefined,{waitUntil:task=>tasks.push(task),
    prewarm:()=>{hints++;return pending.promise;}});
  const open={branch:'main',fromRevisionId:base,operationId:'open'};
  await call('get_model_documentation',{topic:'source_authoring'});
  await assert.rejects(call('open_working_copy',{...open,branch:'other'}));
  assert.equal(tasks.length,0);
  const draft=await call('open_working_copy',open);
  assert.equal(tasks.length,1);
  assert.equal(hints,1);
  assert.deepEqual(await call('open_working_copy',open),draft);
  await call('open_working_copy',{...open,operationId:'other'});
  pending.reject(Error('Compute temporarily unavailable'));
  await Promise.all(tasks);
  const {workingCopyId,draftVersion}=draft;
  const preview=await call('preview_working_copy',{workingCopyId,draftVersion});
  assert.equal(preview.status,'ready');
  assert.equal(hints,1);
});

test('an authorized resume starts compute before preview and skips validation polls',async t=>{
  const tasks=[],started=Promise.withResolvers(),finish=Promise.withResolvers();
  const runtimeDigest='f'.repeat(64);
  let hints=0,now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const {call,base,sql}=await fixture(t,async(id,draftPreview)=>{
    if(!draftPreview) {started.resolve();await finish.promise;}
    return {runtimeDigest,draftPreview};
  },runtimeDigest,{prewarm(){hints++;},waitUntil:task=>tasks.push(task)});
  const draft=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const {workingCopyId,draftVersion}=draft;
  await Promise.all(tasks);
  now+=120_000;
  await assert.rejects(call('get_working_copy',{workingCopyId},'other'),/working_copy_not_found/);
  await call('read_working_file',{workingCopyId,draftVersion,path:'design/vessel.mjs'});
  assert.equal(hints,1);
  assert.deepEqual(await call('get_working_copy',{workingCopyId}),draft);
  await call('get_working_copy',{workingCopyId});
  assert.equal(hints,2);
  const result=await call('preview_working_copy',{workingCopyId,draftVersion,view:{backgroundValidation:true}});
  assert.equal(result.validation.status,'pending');
  await started.promise;
  try {
    now+=120_000;
    assert.equal((await call('get_working_copy',{workingCopyId})).validation.status,'pending');
  } finally {finish.resolve();}
  await Promise.all(tasks);
  assert.equal((await call('get_working_copy',{workingCopyId})).validation.status,'passed');
  assert.equal(hints,2);
  sql.exec("UPDATE source_reports SET document=json_set(document,'$.runtimeDigest',?)",'a'.repeat(64));
  assert.equal((await call('get_working_copy',{workingCopyId})).validation,undefined);
  assert.equal(hints,3);
});

test('hosted edits compute cumulative paths in one Git job, including reverts and legacy workers',async t=>{
  const {call,base,repository,dir}=await fixture(t);
  const {id,initialCommit}=repository;
  const remote='https://example.invalid/moss.git';
  // Exercise the real Git worker with a local-only transport.
  const executable=execFileSync('/bin/sh',['-c','command -v git'],{encoding:'utf8'}).trim();
  const local=pathToFileURL(join(dir,'.git')).href;
  await writeFile(join(dir,'git'),'#!/bin/sh\nexec "'+executable+'" -c protocol.allow=never -c protocol.file.allow=always -c "url.'+local+'.insteadOf='+remote+'" "$@"\n',{mode:0o755});
  const path=process.env.PATH;
  t.after(()=>{process.env.PATH=path;});
  process.env.PATH=dir+delimiter+path;
  const jobs=[],revoked=[];
  const repo={info:()=>({id,remote}),createToken:scope=>({id:scope,plaintext:'fixture'}),revokeToken:scope=>revoked.push(scope)};
  const worker=createArtifactsGitWorker({allowedRemote:(selected,url)=>selected===id && url===remote});
  let legacy=false;
  Object.assign(repository,createArtifactsSourceRepository({artifacts:{get:()=>repo},name:id,id,initialCommit,
    git(request) {
      jobs.push(request.operation);
      if(legacy) delete request.args.changesFrom;
      return worker(request);
    }
  }));
  const {workingCopyId}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const edit=(expectedDraftVersion,edits)=>call('edit_working_files',{workingCopyId,expectedDraftVersion,edits,operationId:'edit-'+expectedDraftVersion});
  const write=(path,text)=>({op:'write',path,text});
  const one=await edit(0,[write('note.txt','note')]);
  const two=await edit(1,[write('extra.txt','extra')]);
  const three=await edit(2,[{op:'delete',path:'note.txt'}]);
  assert.deepEqual(one.changedPaths,['note.txt']);
  assert.deepEqual(two.changedPaths,['extra.txt','note.txt']);
  assert.deepEqual(three.changedPaths,['extra.txt']);
  assert.deepEqual(await edit(2,[{op:'delete',path:'note.txt'}]),three);
  assert.deepEqual(jobs,['edit','edit','edit']);
  assert.deepEqual(revoked,['write','write','write']);
  legacy=true;
  assert.deepEqual((await edit(3,[{op:'delete',path:'extra.txt'}])).changedPaths,[]);
  assert.deepEqual(jobs.slice(3),['edit','changes']);
  assert.deepEqual(revoked.slice(3),['write','read']);
});

test('hosted edit receipts expose only the documented Git measurements and replay without another edit',async t=>{
  const {call,base,repository,sql}=await fixture(t);
  const {text}=await call('get_model_documentation',{topic:'source_authoring'});
  assert.match(text,/fetchedPackBytes/);
  assert.match(text,/reusedGitRepository/);
  const {workingCopyId}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const path='design/vessel.mjs',edits=[{op:'write',path,text:'export const segments = 14;'}];
  let calls=0,profile;
  repository.editWithChanges=()=>{
    calls++;
    return {commit:'a'.repeat(40),changedPaths:[path],profile:{...profile,extra:'redact-me'}};
  };
  const edit=expectedDraftVersion=>call('edit_working_files',{workingCopyId,expectedDraftVersion,edits,operationId:'edit-'+expectedDraftVersion});
  profile={fetchedPackBytes:0,reusedGitRepository:true};
  const saved=await edit(0);
  assert.deepEqual(saved.profile,profile);
  assert.deepEqual(await edit(0),saved);
  assert.equal(calls,1);
  assert.ok(!JSON.stringify(sql.exec('SELECT result FROM source_receipts')).includes('redact-me'));
  assert.equal((await call('get_working_copy',{workingCopyId})).profile,undefined);
  profile={fetchedPackBytes:45,reusedGitRepository:false};
  assert.deepEqual((await edit(1)).profile,profile);
  let version=2;
  for(const fields of [{fetchedPackBytes:-1},{fetchedPackBytes:1.5},{fetchedPackBytes:2**53},{reusedGitRepository:1}]) {
    profile={fetchedPackBytes:0,reusedGitRepository:true,...fields};
    assert.equal((await edit(version++)).profile,undefined);
  }
});

test('a host requiring combined edit paths rejects incomplete results without advancing the draft',async t=>{
  const {call,base,repository,source}=await fixture(t,undefined,undefined,{requireEditChanges:true});
  const {workingCopyId}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const edit={workingCopyId,operationId:'edit',expectedDraftVersion:0,edits:[{op:'write',path:'test.txt',text:'hello'}]};
  const commit='a'.repeat(40);
  repository.changes=()=>assert.fail('unexpected second Git job');
  for(const result of [{commit},{commit,changedPaths:null},{commit,changedPaths:[42]}]) {
    repository.editWithChanges=()=>result;
    await assert.rejects(source.edit(edit,{actor:'owner'}),/changed path list/);
  }
  assert.equal((await call('get_working_copy',{workingCopyId})).draftVersion,0);
  repository.editWithChanges=()=>({commit,changedPaths:[]});
  assert.equal((await call('edit_working_files',edit)).draftVersion,1);
});

test('source edits overlap startup with Git preparation only after ownership and version checks',async t=>{
  const tasks=[],pending=Promise.withResolvers();
  let now=Date.now(),hints=0;
  t.mock.method(Date,'now',()=>now);
  const {call,base,repository}=await fixture(t,undefined,undefined,{
    prewarm(){if(++hints===2) return pending.promise;},waitUntil:task=>tasks.push(task)});
  const {workingCopyId}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const edit={workingCopyId,expectedDraftVersion:0,operationId:'edit',
    edits:[{op:'replace',path:'design/vessel.mjs',oldText:'12',newText:'13'}]};
  await Promise.all(tasks);
  now+=120_000;
  await assert.rejects(call('edit_working_files',edit,'other'),/working_copy_not_found/);
  await assert.rejects(call('edit_working_files',{...edit,expectedDraftVersion:1}),/draft_conflict/);
  assert.equal(hints,1);
  const apply=repository.edit;
  repository.edit=async(...args)=>{
    await Promise.resolve();
    assert.equal(hints,2);
    return apply(...args);
  };
  const result=await call('edit_working_files',edit);
  assert.equal(result.draftVersion,1);
  now+=120_000;
  await call('get_working_copy',{workingCopyId});
  assert.equal(hints,2,'pending hints are coalesced even after the cooldown');
  pending.resolve();
  await Promise.all(tasks);
  assert.deepEqual(await call('edit_working_files',edit),result);
  assert.equal(hints,2);
});

test('only committed non-record working input changes hint compute',async t=>{
  let now=Date.now(),hints=0;
  t.mock.method(Date,'now',()=>now);
  const {call,http,base}=await fixture(t,undefined,undefined,{prewarm(){hints++;},waitUntil(){}});
  const {workingCopyId}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  now+=120_000;
  const evidence={type:'add_evidence',record:{id:'notes',sourcePath:'notes.txt'}};
  await call('edit_working_model',{workingCopyId,expectedDraftVersion:0,operationId:'note',edits:[evidence]});
  assert.equal(hints,1);
  const wall={type:'add_wall',id:'south',roomIds:['observatory'],startMm:[0,0],endMm:[4000,0],heightMm:2500,thicknessMm:120};
  const edit={workingCopyId,expectedDraftVersion:1,operationId:'wall',edits:[wall]};
  const changed=await call('edit_working_model',edit);
  assert.equal(hints,2);
  now+=120_000;
  assert.deepEqual(await call('edit_working_model',edit),changed);
  assert.equal(hints,2);
  const set={workingCopyId,expectedDraftVersion:2,operationId:'catalog',components:{catalog:{assets:[]}}};
  assert.equal((await http('set_working_inputs',set)).status,200);
  assert.equal(hints,3);
});

const pinRequest = (revisionId,operationId,title) => ({branch:'main',roomId:'observatory',baseRevisionId:revisionId,operationId,
  items:[{title,role:'inspiration',sourceUrl:`https://fixture.example/${operationId}`}]});

test('HTTP and MCP save board references through the exact source build and replay the same receipt',async t=>{
  const builds = [];
  const {http,call,base,store,accept}=await fixture(t,(workingCopyId,draftPreview,_view,{state})=>{
    const titles = state.boards.pins?.map(pin=>pin.title) ?? [];
    builds.push({workingCopyId,draftPreview,titles});
    return {roomFingerprints:{observatory:createHash('sha256').update(JSON.stringify(titles)).digest('hex')}};
  });
  assert.match((await call('get_model_documentation',{topic:'source_authoring'})).text,/save_pins/);
  const native = await call('save_pins',pinRequest(base,'native-ref','Native reference'));
  assert.equal(native.results[0].status,'created');
  assert.deepEqual(builds,[]);
  const draft = await call('open_working_copy',{branch:'main',fromRevisionId:native.revisionId,operationId:'open'});
  const accepted = await accept(draft,'attach');
  const request = pinRequest(accepted.revisionId,'source-ref','Source reference');
  const response = await http('save_pins',request);
  const original = await response.json();
  assert.equal(response.status,200,JSON.stringify(original));
  assert.equal(original.results[0].status,'created');
  const {roomLink,...storedReceipt} = original;
  assert.equal(roomLink,`/design.html?projectId=moss&revision=${original.revisionId}&room=observatory`);
  assert.deepEqual(await call('save_pins',request),original);
  assert.deepEqual(store.receipt(request.operationId),storedReceipt);
  await assert.rejects(call('save_pins',{...request,items:[{...request.items[0],title:'Different request'}]}),/operation_reused/);
  assert.deepEqual(builds.map(({draftPreview,titles})=>({draftPreview,titles})),[
    {draftPreview:false,titles:['Native reference']},{draftPreview:false,titles:['Native reference','Source reference']},
  ]);
  const historical = store.getRevision(accepted.revisionId);
  const revision = store.getRevision(original.revisionId);
  assert.deepEqual(revision.parentRevisionIds,[historical.id]);
  assert.deepEqual(historical.state.boards.pins.map(pin=>pin.title),['Native reference']);
  assert.deepEqual(revision.state.boards.pins.map(pin=>pin.title),['Native reference','Source reference']);
  assert.equal(revision.state.source.commit,historical.state.source.commit);
  assert.notEqual(revision.state.source.build.outputId,historical.state.source.build.outputId);
  assert.deepEqual(revision.sourceReview,{outputId:revision.state.source.build.outputId,coverage:'recorded',roomIds:['observatory'],shared:false});
  assert.ok(revision.summaries.some(row=>row.roomId==='observatory' && row.text.includes('Changed built room')));
  assert.equal(store.events().events.filter(event=>event.operationId===request.operationId).length,1);
  const duplicate = await call('save_pins',{...request,baseRevisionId:revision.id,operationId:'no-change'});
  assert.equal(duplicate.results[0].status,'existing');
  assert.equal(duplicate.revisionId,revision.id);
  assert.equal(builds.length,2);
});

test('a failed or stale source pin build leaves the request retryable without advancing the branch',async t=>{
  const start = Promise.withResolvers(), release = Promise.withResolvers();
  let fail = true, pause = true;
  const {http,call,base,store,accept}=await fixture(t,async workingCopyId=>{
    if (workingCopyId==='save-pins-left' && fail) return {status:'failed',diagnostics:[{message:'Fixture build rejected the pin'}]};
    if (workingCopyId==='save-pins-left' && pause) {start.resolve();await release.promise;}
    return {};
  });
  const native = await call('save_pins',pinRequest(base,'native-ref','Native reference'));
  const draft = await call('open_working_copy',{branch:'main',fromRevisionId:native.revisionId,operationId:'open'});
  const source = await accept(draft,'attach');
  const leftRequest = pinRequest(source.revisionId,'left','Left reference');
  const failure = await http('save_pins',leftRequest);
  assert.equal(failure.status,409);
  const {error:buildError} = await failure.json();
  assert.equal(buildError.code,'source_build_incomplete');
  assert.deepEqual(buildError.details.diagnostics,[{message:'Fixture build rejected the pin'}]);
  assert.equal(store.listBranches()[0].headRevisionId,source.revisionId);
  assert.throws(()=>store.receipt('left'),{code:'not_found'});

  fail = false;
  const inFlight = call('save_pins',leftRequest);
  const rejected = assert.rejects(inFlight,/branch_conflict/);
  await start.promise;
  const right = await call('save_pins',pinRequest(source.revisionId,'right','Right reference'));
  pause = false;
  release.resolve();
  await rejected;
  assert.equal(store.listBranches()[0].headRevisionId,right.revisionId);
  assert.throws(()=>store.receipt('left'),{code:'not_found'});

  const left = await call('save_pins',leftRequest);
  assert.deepEqual(store.getRevision(left.revisionId).parentRevisionIds,[right.revisionId]);
  assert.deepEqual(store.getRevision(left.revisionId).state.boards.pins.map(pin=>pin.title),['Native reference','Right reference','Left reference']);
  assert.equal(store.events().events.filter(event=>event.operationId==='left').length,1);
});

test('pin saves reject partial and stale runtime outputs, then replay a concurrent retry',async t=>{
  const runtimeDigest = 'd'.repeat(64), started = Promise.withResolvers(), release = Promise.withResolvers();
  let attempts = 0;
  const {call,base,store,accept} = await fixture(t,async workingCopyId=>{
    if (workingCopyId==='save-pins-concurrent') {
      attempts++;
      if (attempts===1) return {runtimeDigest,draftPreview:true};
      if (attempts===2) return {runtimeDigest:'e'.repeat(64)};
      if (attempts===3) {started.resolve();await release.promise;}
    }
    return {runtimeDigest};
  },runtimeDigest);
  const draft = await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const source = await accept(draft,'attach');
  const save = ()=>call('save_pins',pinRequest(source.revisionId,'concurrent','One reference'));
  await assert.rejects(save(),/placement_validation_failed/);
  await assert.rejects(save(),/source_runtime_mismatch/);
  assert.equal(store.listBranches()[0].headRevisionId,source.revisionId);
  assert.throws(()=>store.receipt('concurrent'),{code:'not_found'});

  const first=save();
  await started.promise;
  const second=await save();
  release.resolve();
  assert.deepEqual(await first,second);
  assert.equal(store.events().events.filter(event=>event.operationId==='concurrent').length,1);
});

test('a surface advisory survives preview reuse and review without blocking publication',async t=>{
  const renderWarnings=[{kind:'coplanar_overlap',owners:['slab','paint'],areaM2:2,pointM:[0,1,0],message:'Check the finish.'}];
  const runtimeDigest='d'.repeat(64);
  const {call,base,accept}=await fixture(t,()=>({renderWarnings,runtimeDigest,strictValidated:true}),runtimeDigest,{shareUnrenderedPreviews:true});
  const draft=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const version={workingCopyId:draft.workingCopyId,draftVersion:draft.draftVersion};
  assert.deepEqual((await call('preview_working_copy',version)).renderWarnings,renderWarnings);
  const report=await call('review_working_copy',version);
  assert.equal(report.profile.reusedBuildFrom,'preview');
  assert.deepEqual(report.renderWarnings,renderWarnings);
  assert.deepEqual(report.diagnostics,[]);
  await accept(draft,'publish');
});

test('MCP documents and applies inline sliding doors in a private source draft',async t=>{
  const runtimeDigest='a'.repeat(64);
  const {call,base:initial,store,accept}=await fixture(t,()=>({runtimeDigest}),runtimeDigest);
  assert.equal((await call('get_model_documentation',{revisionId:initial})).editPath,'typed');
  const draft=await call('open_working_copy',{branch:'main',fromRevisionId:initial,operationId:'setup'});
  const {revisionId:base}=await accept(draft,'publish');
  const docs=await call('get_model_documentation',{topic:'wall_openings',revisionId:base});
  assert.equal(docs.revisionId,base);
  assert.equal(docs.editPath,'working_copy');
  assert.equal(docs.savedRuntimeDigest,runtimeDigest);
  assert.match(docs.text,/edit_working_model/);
  const {inputSchema}=await call('get_model_documentation',{topic:'tool/edit_working_model'});
  const schema=inputSchema.properties.edits.items.oneOf.find(op=>op.properties.type.const==='add_door');
  assert.equal(schema.properties.doorType.const,'inline-sliding');
  assert.deepEqual(schema.properties.faceSide.enum,['left','right']);
  assert.deepEqual(docs.tools.find(t=>t.name==='edit_working_model').operations.find(op=>op.properties.type.const==='add_door'),schema);
  const {workingCopyId}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const edit=(expectedDraftVersion,operationId,...edits)=>call('edit_working_model',{workingCopyId,expectedDraftVersion,operationId,edits});
  const read=async draftVersion=>(await call('read_working_input',{workingCopyId,draftVersion,component:'model',group:'openings'})).value;
  const wall={type:'add_wall',id:'south',roomIds:['observatory'],startMm:[0,0],endMm:[4000,0],heightMm:2500,thicknessMm:120};
  const door={id:'closet',wallId:'south',offsetMm:200,widthMm:1600,heightMm:2100,sillMm:0,doorType:'inline-sliding'};
  const {type,...fields}=wall;
  await assert.rejects(call(type,{branch:'main',baseRevisionId:base,operationId:'rejected',...fields}),error=>{
    assert.equal(error.details.code,'source_build_required');
    assert.equal(error.details.documentationTopic,'source_authoring');
    assert.match(error.details.message,/open_working_copy.*edit_working_model.*review_working_copy/);
    return true;
  });
  const added=await edit(0,'add',wall,{type:'add_door',...door});
  const change={type:'edit_opening',id:door.id};
  const flipped=await edit(added.draftVersion,'flip',{...change,faceSide:'left'});
  await assert.rejects(edit(flipped.draftVersion,'invalid',{...change,faceSide:'up'}),error=>
    error.details.code==='invalid_arguments' && error.details.details.path==='/edits/0/faceSide');
  assert.deepEqual(await read(added.draftVersion),[{kind:'door',...door}]);
  assert.deepEqual(await read(flipped.draftVersion),[{kind:'door',...door,faceSide:'left'}]);
  assert.equal(store.listBranches()[0].headRevisionId,base);
});

test('a runtime upgrade rebuilds a saved draft and replaces its earlier strict report',async t=>{
  const current='e'.repeat(64),older='d'.repeat(64);
  let builds=0;
  const {call,base,sql}=await fixture(t,()=>{builds++;return {runtimeDigest:current};},current);
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const prior=await call('review_working_copy',{workingCopyId,draftVersion});
  sql.exec('UPDATE source_builds SET view=replace(view,?,?)',current,older);
  sql.exec("UPDATE source_reports SET document=json_set(document,'$.runtimeDigest',?)",older);
  const next=await call('review_working_copy',{workingCopyId,draftVersion});
  assert.equal(builds,2);
  assert.notEqual(next.reportId,prior.reportId);
  assert.equal(next.runtimeDigest,current);
  assert.equal((await call('review_working_copy',{workingCopyId,draftVersion})).reportId,next.reportId);
});

test('MCP advertises host timing and preserves the original preview measurements on replay',async t=>{
  const host={computeState:'join',computeWaitMs:320,computeStartupMs:4000,computePrewarm:true,
    cachedAssets:0,packedAssets:48,packetReads:3,packetWrites:0};
  let builds=0;
  const {call,base}=await fixture(t,(_,draftPreview)=>{
    builds++;
    return {draftPreview,profile:{host}};
  });
  const info=await call('get_model_documentation',{topic:'tool/preview_working_copy'});
  assert.match(info.description,/profile\.host/);
  assert.match(info.description,/profile\.work/);
  const docs=await call('get_model_documentation',{topic:'source_authoring'});
  for(const key of ['handoffHits','restoredParts','profile.work']) assert.ok(docs.text.includes(key));
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const input={workingCopyId,draftVersion};
  for(let i=0;i<2;i++) assert.deepEqual((await call('preview_working_copy',input)).profile.host,host);
  assert.equal(builds,1);
  assert.deepEqual((await call('review_working_copy',input)).profile.host,host);
});

test('room and house previews share a scene build while stills and strict review keep separate receipts',async t=>{
  const builds=[];
  const {call,base}=await fixture(t,(_,draftPreview,view)=>{
    builds.push({draftPreview,view});
    return draftPreview ? {draftPreview:true} : {};
  },undefined,{shareUnrenderedPreviews:true});
  const docs=await call('get_model_documentation',{topic:'source_authoring'});
  for(const field of ['view.orbitDeg','updateMatrixWorld(true)','profile.reusedBuildFrom','profile.reusedStill','profile.incremental','profile.geometry','profile.host.computeWaitMs','computeStartupMs','packedAssets','draftRoomId','cleanBuild']) assert.ok(docs.text.includes(field));
  const draft=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const {workingCopyId,draftVersion}=draft;
  const preview=(view,user)=>call('preview_working_copy',{workingCopyId,draftVersion,...(view?{view}:{})},user);
  const scope={roomId:'observatory',includeStill:false};
  await assert.rejects(preview({roomId:'absent'}),/invalid_view/);
  await assert.rejects(preview({orbitDeg:180}),/invalid_view/);
  await assert.rejects(preview({...scope,orbitDeg:361}),/Invalid numeric value/);
  assert.deepEqual(builds,[]);
  const [room,house]=await Promise.all([preview(scope),preview()]);
  assert.equal(room.previewId,house.previewId);
  assert.match(room.viewerUrl,/\?scope=room%2Fobservatory$/);
  assert.doesNotMatch(house.viewerUrl,/scope=/);
  assert.deepEqual(await preview(scope),room);
  const opposite=await preview({...scope,orbitDeg:180});
  assert.equal(opposite.previewId,room.previewId);
  assert.equal(opposite.viewerUrl,room.viewerUrl+'&orbitDeg=180');
  await assert.rejects(preview(scope,'different'),/working_copy_not_found/);
  const stillView={...scope,includeStill:true,orbitDeg:-90};
  const still=await preview(stillView);
  assert.match(still.viewerUrl,/scope=room%2Fobservatory&orbitDeg=-90$/);
  assert.notEqual(still.previewId,house.previewId);
  assert.deepEqual(await preview(stillView),still);
  const report=await call('review_working_copy',{workingCopyId,draftVersion});
  assert.ok(report.reportId);
  assert.deepEqual(builds,[
    {draftPreview:true,view:{}},
    {draftPreview:true,view:stillView},
    {draftPreview:false,view:{}}
  ]);
});

test('room drafts stay private to their room and version while review, clean checks and publication use the full scene',async t=>{
  const builds=[],runtimeDigest='c'.repeat(64),sceneFingerprint='f'.repeat(64);
  const {call,base,accept,store}=await fixture(t,(_,draftPreview,view,{cleanBuild})=>{
    builds.push({draftPreview,view,cleanBuild});
    if(!draftPreview || cleanBuild || !view.roomId) {
      const outputId='d'.repeat(64);
      return {runtimeDigest,sceneFingerprint,strictValidated:true,outputId,viewerUrl:'/source-previews/'+outputId};
    }
    const outputId=(view.roomId==='annex'?'a':'b').repeat(64);
    return {runtimeDigest,outputId,viewerUrl:'/source-previews/'+outputId,draftRoomId:view.roomId,draftPreview:true,
      profile:{geometry:{preparedHits:2}},...(view.includeStill?{still:{data:'test'}}:{})};
  },runtimeDigest,{roomDrafts:true,shareUnrenderedPreviews:true,retainedSceneFingerprint:async()=>sceneFingerprint});
  const open=(fromRevisionId,operationId)=>call('open_working_copy',{branch:'main',fromRevisionId,operationId});
  const draft=await open(base,'first');
  const preview=({workingCopyId,draftVersion},view)=>call('preview_working_copy',{workingCopyId,draftVersion,view});
  const scope={roomId:'observatory'};
  const [room,opposite,annex]=await Promise.all([
    preview(draft,scope),preview(draft,{...scope,orbitDeg:180}),preview(draft,{roomId:'annex'})
  ]);
  assert.equal(room.draftRoomId,'observatory');
  assert.equal(room.draftPreview,true);
  assert.equal(room.profile.geometry.preparedHits,2);
  assert.match(room.viewerUrl,/\?scope=room%2Fobservatory$/);
  assert.equal(opposite.previewId,room.previewId);
  assert.equal(opposite.viewerUrl,room.viewerUrl+'&orbitDeg=180');
  assert.equal(annex.draftRoomId,'annex');
  assert.notEqual(annex.outputId,room.outputId);
  assert.equal(builds.length,2);
  const still=await preview(draft,{...scope,includeStill:true,orbitDeg:90});
  assert.equal(still.draftRoomId,scope.roomId);
  assert.notEqual(still.previewId,room.previewId);
  assert.match(still.viewerUrl,/\?scope=room%2Fobservatory&orbitDeg=90$/);
  const accepted=await accept(draft,'publish');
  const full=store.getRevision(accepted.revisionId).state.source.build;
  assert.notEqual(full.outputId,room.outputId);
  assert.doesNotMatch(full.viewerUrl,/scope=/);
  assert.deepEqual(builds.slice(3),[{draftPreview:false,view:{},cleanBuild:false}]);
  assert.deepEqual(await preview(draft,scope),room);
  const next=await open(accepted.revisionId,'again');
  const house=await preview(next,{});
  assert.equal(house.profile.reusedBuildFrom,'revision');
  assert.equal(house.outputId,full.outputId);
  const rebuilt=await preview(next,scope);
  assert.equal(rebuilt.draftRoomId,scope.roomId);
  assert.notEqual(rebuilt.previewId,room.previewId);
  const clean=await preview(next,{...scope,cleanBuild:true});
  assert.equal(clean.draftRoomId,undefined);
  assert.equal(clean.outputId,full.outputId);
  assert.deepEqual(builds.slice(4),[
    {draftPreview:true,view:scope,cleanBuild:false},
    {draftPreview:true,view:{},cleanBuild:true}
  ]);
});

test('review does not wait for an in-flight room draft or compare its output with full clean evidence',async t=>{
  const started=Promise.withResolvers(),resume=Promise.withResolvers();
  const {call,base}=await fixture(t,async(_,draftPreview,view)=>{
    if(!draftPreview) return {strictValidated:true};
    started.resolve();
    await resume.promise;
    return {draftPreview:true,draftRoomId:view.roomId,outputId:'e'.repeat(64)};
  },undefined,{roomDrafts:true,shareUnrenderedPreviews:true});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const input={workingCopyId,draftVersion};
  const pending=call('preview_working_copy',{...input,view:{roomId:'observatory'}});
  await started.promise;
  try {
    const report=await call('review_working_copy',input);
    const clean=await call('review_working_copy',{...input,cleanBuild:true});
    assert.equal(clean.outputId,report.outputId);
  } finally {resume.resolve();}
  const room=await pending;
  assert.notEqual((await call('review_working_copy',input)).outputId,room.outputId);
});

test('missing, unexpected and contradictory room receipts are rejected before caching',async t=>{
  let receipt;
  const {call,base}=await fixture(t,()=>receipt,undefined,{roomDrafts:true,shareUnrenderedPreviews:true});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const input={workingCopyId,draftVersion},view={roomId:'observatory'};
  for(receipt of [{strictValidated:true},{draftPreview:true,draftRoomId:'annex'},
    {draftRoomId:view.roomId},{draftRoomId:view.roomId,draftPreview:true,strictValidated:true}]) {
    await assert.rejects(call('preview_working_copy',{...input,view}),/source_build_scope_mismatch/);
  }
  receipt={draftRoomId:view.roomId,draftPreview:true};
  await assert.rejects(call('review_working_copy',input),/source_build_scope_mismatch/);
  await assert.rejects(call('preview_working_copy',{...input,view:{...view,cleanBuild:true}}),/source_build_scope_mismatch/);
  assert.equal((await call('preview_working_copy',{...input,view})).draftRoomId,view.roomId);
});

test('an exact validated preview supplies the strict scene for review, never the report or a scoped URL',async t=>{
  const builds=[],runtimeDigest='c'.repeat(64);
  const {call,base,accept,store}=await fixture(t,(_,draftPreview,view,{cleanBuild})=>{
    builds.push({draftPreview,cleanBuild});
    return {strictValidated:true,runtimeDigest,profile:{elapsedMs:17000},...(view.includeStill?{still:{data:'test'}}:{})};
  },runtimeDigest,{shareUnrenderedPreviews:true});
  const draft=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const {workingCopyId,draftVersion}=draft, input={workingCopyId,draftVersion};
  const preview=await call('preview_working_copy',{...input,view:{roomId:'observatory'}});
  assert.match(preview.viewerUrl,/scope=room%2Fobservatory/);
  assert.equal(preview.draftPreview,true);
  assert.equal(preview.profile.elapsedMs,17000);
  await assert.rejects(call('review_working_copy',input,'other'),/working_copy_not_found/);
  const review=await call('review_working_copy',input);
  assert.equal(review.outputId,preview.outputId);
  assert.doesNotMatch(review.viewerUrl,/scope=/);
  assert.notEqual(review.reportId,preview.previewId);
  assert.deepEqual(review.profile,{reusedBuildFrom:'preview'});
  assert.deepEqual(builds,[{draftPreview:true,cleanBuild:false}]);
  const verified=await call('review_working_copy',{...input,cleanBuild:true});
  assert.notEqual(verified.reportId,review.reportId);
  assert.equal(verified.outputId,review.outputId);
  const edited=await call('edit_working_files',{workingCopyId,expectedDraftVersion:0,operationId:'edit',
    edits:[{op:'replace',path:'design/vessel.mjs',oldText:'12',newText:'13'}]});
  const still=await call('preview_working_copy',{workingCopyId,draftVersion:1,view:{roomId:'observatory',includeStill:true}});
  const accepted=await accept(edited,'publish');
  assert.notEqual(still.outputId,preview.outputId);
  const build=store.getRevision(accepted.revisionId).state.source.build;
  assert.equal(build.outputId,still.outputId);
  assert.doesNotMatch(build.viewerUrl,/scope=/);
  assert.equal(build.still,undefined);
  assert.deepEqual(builds,[{draftPreview:true,cleanBuild:false},{draftPreview:false,cleanBuild:true},{draftPreview:true,cleanBuild:false}]);
});

test('unverified, diagnostic, draft-only, mismatched runtime and clean previews never supply strict builds',async t=>{
  const runtimeDigest='c'.repeat(64);
  for(const [extra,cleanBuild=false] of [[null],[{diagnostics:[{kind:'floor_contact'}]}],
    [{draftPreview:true}],[{runtimeDigest:'d'.repeat(64)}],[{},true]]) {
    const builds=[];
    const {call,base}=await fixture(t,(_,draftPreview)=>{
      builds.push(draftPreview);
      return draftPreview && extra ? {strictValidated:true,runtimeDigest,...extra} : {runtimeDigest};
    },runtimeDigest,{shareUnrenderedPreviews:true});
    const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
    await call('preview_working_copy',{workingCopyId,draftVersion,view:{cleanBuild}});
    await call('review_working_copy',{workingCopyId,draftVersion});
    assert.deepEqual(builds,[true,false]);
  }
});

test('a parallel review can use an in-flight validated preview but a different still invalidates it',async t=>{
  const builds=[];
  const {call,base}=await fixture(t,(_,draftPreview,view)=>{
    builds.push(draftPreview);
    return {strictValidated:true,...(view.includeStill?{outputId:'d'.repeat(64)}:{})};
  },undefined,{shareUnrenderedPreviews:true});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const input={workingCopyId,draftVersion};
  const [preview,report]=await Promise.all([call('preview_working_copy',input),call('review_working_copy',input)]);
  assert.equal(preview.outputId,report.outputId);
  assert.deepEqual(builds,[true]);
  await assert.rejects(call('preview_working_copy',{...input,view:{includeStill:true}}),/source_rebuild_mismatch/);
  await assert.rejects(call('review_working_copy',input),/source_rebuild_mismatch/);
});

test('the unchanged published scene can be opened only for matching inputs, runtime and retained manifest',async t=>{
  const runtimeDigest='c'.repeat(64),sceneFingerprint='a'.repeat(64);
  let retained=sceneFingerprint,builds=0;
  const {call,base,accept,store}=await fixture(t,()=>{
    builds++;
    return {runtimeDigest,sceneFingerprint};
  },runtimeDigest,{shareUnrenderedPreviews:true,retainedSceneFingerprint:async()=>{
    if(retained instanceof Error) throw retained;
    return retained;
  }});
  const open=(fromRevisionId,operationId)=>call('open_working_copy',{branch:'main',fromRevisionId,operationId});
  const {revisionId}=await accept(await open(base,'first'),'publish');
  const baseline=store.getRevision(revisionId).state.source.build;
  const {workingCopyId,draftVersion}=await open(revisionId,'inspect');
  const input={workingCopyId,draftVersion};
  const preview=await call('preview_working_copy',{...input,view:{roomId:'observatory'}});
  assert.equal(preview.outputId,baseline.outputId);
  assert.match(preview.viewerUrl,/scope=room%2Fobservatory/);
  assert.equal(preview.profile.reusedBuildFrom,'revision');
  assert.equal(builds,1);
  await call('preview_working_copy',{...input,view:{cleanBuild:true}});
  await call('preview_working_copy',{...input,view:{includeStill:true}});
  assert.equal(builds,3);
  const edit=await call('edit_working_model',{workingCopyId,expectedDraftVersion:0,operationId:'typed',edits:[{type:'add_evidence',record:{id:'notes',sourcePath:'notes.txt'}}]});
  await call('preview_working_copy',{workingCopyId,draftVersion:edit.draftVersion});
  assert.equal(builds,4);
  for(const hash of [null,'b'.repeat(64),Error('invalid manifest')]) {
    retained=hash;
    const fresh=await open(revisionId,crypto.randomUUID());
    const rebuilt=await call('preview_working_copy',{workingCopyId:fresh.workingCopyId,draftVersion:0});
    assert.equal(rebuilt.profile?.reusedBuildFrom,undefined);
  }
  assert.equal(builds,7);
});

test('a rejected inventory cannot return through a saved revision with the same manifest',async t=>{
  const runtimeDigest='c'.repeat(64),sceneFingerprint='a'.repeat(64);
  let valid=true,checks=0,builds=0;
  const {call,base,accept}=await fixture(t,()=>{
    builds++;
    return {runtimeDigest,sceneFingerprint,strictValidated:true};
  },runtimeDigest,{shareUnrenderedPreviews:true,retainedSceneFingerprint:async()=>sceneFingerprint,
    async verifyRetainedPreview(){checks++;return valid;}});
  const open=(fromRevisionId,operationId)=>call('open_working_copy',{branch:'main',fromRevisionId,operationId});
  const {revisionId}=await accept(await open(base,'first'),'publish');
  const preview=async operationId=>{
    const {workingCopyId,draftVersion}=await open(revisionId,operationId);
    return call('preview_working_copy',{workingCopyId,draftVersion});
  };
  assert.equal((await preview('one')).profile.reusedBuildFrom,'revision');
  assert.equal((await preview('two')).profile.reusedBuildFrom,'draft');
  valid=false;
  assert.equal((await preview('three')).profile?.reusedBuildFrom,undefined);
  assert.equal(checks,3);
  assert.equal(builds,2);
});

test('a restarted local service does not trust a previous session preview for review',async t=>{
  const {call,base,store,sql,transaction,repository}=await fixture(t,()=>({strictValidated:true}),undefined,{shareUnrenderedPreviews:true});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const input={workingCopyId,draftVersion};
  await call('preview_working_copy',input);
  const outputId='f'.repeat(64);
  const restarted=createSourceWorkingCopies({store,sql,transaction,repository,shareUnrenderedPreviews:true,
    build:async()=>({status:'ready',outputId,viewerUrl:'/source-previews/'+outputId})});
  const review=await restarted.review(input,{actor:'owner'});
  assert.equal(review.outputId,outputId);
});

test('local reviews compare builds only within one compiler session',async t=>{
  const sceneFingerprint='a'.repeat(64);
  const {call,base,store,sql,transaction,repository}=await fixture(t,()=>({sceneFingerprint}));
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const input={workingCopyId,draftVersion},ctx={actor:'owner'};
  const original=await call('review_working_copy',input);
  const restart=()=>createSourceWorkingCopies({store,sql,transaction,repository,
    async build({cleanBuild}) {
      const outputId=(cleanBuild?'c':'b').repeat(64);
      return {status:'ready',outputId,sceneFingerprint,viewerUrl:'/source-previews/'+outputId};
    }});
  // A new viewer bundle changes the output ID even for an identical scene.
  const upgraded=restart();
  const next=await upgraded.review(input,ctx);
  assert.equal(next.sceneFingerprint,original.sceneFingerprint);
  assert.notEqual(next.outputId,original.outputId);
  assert.notEqual(next.reportId,original.reportId);
  assert.equal(next.session,undefined);
  assert.deepEqual(await upgraded.review(input,ctx),next);
  const current=restart();
  const firstReview=await current.review(input,ctx);
  assert.equal(firstReview.outputId,next.outputId);
  assert.notEqual(firstReview.reportId,next.reportId);
  await assert.rejects(current.review({...input,cleanBuild:true},ctx),/builds differ/);
  await assert.rejects(current.review(input,ctx),/builds differ/);
  assert.equal((await restart().review(input,ctx)).outputId,next.outputId);
});

test('a divergent clean preview invalidates a previously reviewed scene and blocks publication',async t=>{
  const {call,base,store}=await fixture(t,(_id,_draft,_view,{cleanBuild})=>({
    strictValidated:true,...(cleanBuild?{outputId:'d'.repeat(64)}:{})
  }),undefined,{shareUnrenderedPreviews:true});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const input={workingCopyId,draftVersion};
  await call('preview_working_copy',input);
  const saved=await call('review_working_copy',input);
  await assert.rejects(call('preview_working_copy',{...input,view:{cleanBuild:true,roomId:'observatory'}}),/source_rebuild_mismatch/);
  await assert.rejects(call('review_working_copy',input),/source_rebuild_mismatch/);
  await assert.rejects(call('commit_working_copy',{workingCopyId,expectedDraftVersion:draftVersion,expectedHeadRevisionId:base,
    reportId:saved.reportId,intent:'Publish the earlier view',summaries:[],operationId:'blocked'}),/source_rebuild_mismatch/);
  assert.equal(store.listBranches()[0].headRevisionId,base);
});

test('a clean preview finishing first detects a divergent strict build already in progress',async t=>{
  const started=Promise.withResolvers(),resume=Promise.withResolvers();
  const {call,base}=await fixture(t,async(_id,draftPreview)=>{
    if(draftPreview) return {strictValidated:true,outputId:'d'.repeat(64)};
    started.resolve();
    await resume.promise;
    return {strictValidated:true};
  },undefined,{shareUnrenderedPreviews:true});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const input={workingCopyId,draftVersion};
  const review=call('review_working_copy',input);
  await started.promise;
  try {
    const preview=await call('preview_working_copy',{...input,view:{cleanBuild:true}});
    assert.equal(preview.status,'ready');
  } finally {resume.resolve();}
  await assert.rejects(review,/source_rebuild_mismatch/);
  await assert.rejects(call('review_working_copy',input),/source_rebuild_mismatch/);
});

test('a divergent first clean review blocks the attested preview even without a prior report',async t=>{
  const {call,base}=await fixture(t,(_id,_preview,_view,{cleanBuild})=>cleanBuild?
    {outputId:'d'.repeat(64)}:{strictValidated:true},undefined,{shareUnrenderedPreviews:true});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const input={workingCopyId,draftVersion};
  await call('preview_working_copy',input);
  await assert.rejects(call('review_working_copy',{...input,cleanBuild:true}),/source_rebuild_mismatch/);
  await assert.rejects(call('review_working_copy',input),/source_rebuild_mismatch/);
});

test('an exact private clean review rebuilds with scope and replaces the receipt for the same output',async t=>{
  const builds=[],runtimeDigest='c'.repeat(64);
  const {call,base}=await fixture(t,(_,draftPreview,view,mode)=>{
    builds.push({draftPreview,view,...mode});
    return {runtimeDigest};
  },runtimeDigest);
  const {workingCopyId,draftVersion,sourceCommit}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const input={workingCopyId,draftVersion};
  const prepare=overrides=>call('review_working_copy',{...input,...overrides});
  const normal=await prepare();
  await assert.rejects(call('review_working_copy',{...input,cleanBuild:true},'different'),/working_copy_not_found/);
  const clean=await prepare({cleanBuild:true});
  assert.equal(clean.sourceCommit,sourceCommit);
  assert.equal(clean.runtimeDigest,runtimeDigest);
  assert.equal(clean.outputId,normal.outputId);
  assert.notEqual(clean.reportId,normal.reportId);
  assert.deepEqual(await prepare(),clean);
  assert.equal(builds.length,2);
  assert.deepEqual(builds.map(({draftPreview,cleanBuild,view})=>({draftPreview,cleanBuild,view})),[
    {draftPreview:false,cleanBuild:false,view:{}},
    {draftPreview:false,cleanBuild:true,view:{}}
  ]);
  assert.equal(builds[0].cacheOwner,builds[1].cacheOwner);
  assert.ok(builds[0].cacheOwner);
});

test('a divergent clean build blocks review and acceptance for the exact draft and runtime',async t=>{
  const {call,base,store}=await fixture(t,(_id,_preview,_view,{cleanBuild})=>cleanBuild?{outputId:'d'.repeat(64)}:{},'c'.repeat(64));
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const input={workingCopyId,draftVersion};
  const saved=await call('review_working_copy',input);
  await assert.rejects(call('review_working_copy',{...input,cleanBuild:true}),/source_rebuild_mismatch/);
  await assert.rejects(call('review_working_copy',input),/source_rebuild_mismatch/);
  await assert.rejects(call('commit_working_copy',{workingCopyId,expectedDraftVersion:draftVersion,expectedHeadRevisionId:base,
    reportId:saved.reportId,intent:'Review the exact output',summaries:[],operationId:'reject-divergent-output'}),/source_rebuild_mismatch/);
  assert.equal(store.listBranches()[0].headRevisionId,base);
});

test('MCP searches exact private versions, returning scoped line matches and resumable pages', async t => {
  const {call,base,store,repository}=await fixture(t);
  const {workingCopyId}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open-search'});
  const {draftVersion,sourceCommit}=await call('edit_working_files',{workingCopyId,expectedDraftVersion:0,operationId:'write-fixture',edits:[
    {op:'write',path:'outside.mjs',text:'[opening]'},
    {op:'write',path:'design/hall/detail.mjs',text:'ignored\n'+'.'.repeat(512)+'[opening]\n[opening] twice [opening]'},
    {op:'write',path:'design/landing.mjs',text:'[Opening]\n[opening]'}
  ]});
  assert.equal(await repository.readLimited(sourceCommit,'design/hall/detail.mjs',64),null);
  const search={workingCopyId,draftVersion,query:'[opening]',directory:'design',limit:1};
  await assert.rejects(call('search_working_files',search,'visitor'),/working_copy_not_found/);
  await assert.rejects(call('search_working_files',{...search,draftVersion:99}),/working_copy_not_found/);
  const old=await call('search_working_files',{...search,draftVersion:0});
  assert.equal(old.nextCursor,null);
  assert.deepEqual(old.matches,[]);
  const first=await call('search_working_files',search);
  assert.equal(first.sourceCommit,sourceCommit);
  assert.equal(first.matches[0].line,2);
  assert.equal(first.matches[0].column,513);
  assert.equal(first.matches[0].excerpt,'.'.repeat(64)+'[opening]');
  const cursor=first.nextCursor;
  for (const change of [{draftVersion:0},{query:'ignored'},{directory:''},{cursor:'malformed'}]) {
    await assert.rejects(call('search_working_files',{...search,cursor,...change}),/invalid_cursor/);
  }
  const rest=await call('search_working_files',{...search,limit:10,cursor});
  assert.equal(rest.nextCursor,null);
  assert.deepEqual(rest.matches.map(({path,line})=>[path,line]),[['design/hall/detail.mjs',3],['design/landing.mjs',2]]);
  assert.equal((await call('get_working_copy',{workingCopyId})).draftVersion,draftVersion);
  assert.equal(store.listBranches()[0].headRevisionId,base);
});

test('MCP edits an isolated exact Git tree, retains failed drafts, and requires the matching review for publication',async t=>{
  const {call,http,base,store,accept}=await fixture(t);
  const args={branch:'main',fromRevisionId:base,operationId:'open'};
  const opened=await call('open_working_copy',args),{workingCopyId}=opened;
  assert.deepEqual(await call('open_working_copy',args),opened);
  await assert.rejects(call('get_working_copy',{workingCopyId},'different'),/working_copy_not_found/);
  const list=await call('list_working_files',{workingCopyId,draftVersion:0,directory:'design'});
  assert.deepEqual(list.entries.map(e=>e.name),['vessel.mjs']);
  const edit={workingCopyId,expectedDraftVersion:0,operationId:'atomic',edits:[{op:'write',path:'new.mjs',text:'\nexport {};\n'},{op:'delete',path:'missing'}]};
  await assert.rejects(call('edit_working_files',edit),/does not exist/);
  assert.equal((await call('get_working_copy',{workingCopyId})).draftVersion,0);
  const broken=await call('edit_working_files',{...edit,operationId:'break',edits:[{op:'write',path:'design/vessel.mjs',text:'broken\n'}]});
  assert.equal((await call('preview_working_copy',{workingCopyId,draftVersion:broken.draftVersion})).status,'failed');
  assert.equal(store.listBranches()[0].headRevisionId,base);
  const fixed=await call('edit_working_files',{...edit,expectedDraftVersion:1,operationId:'fix',edits:[{op:'replace',path:'design/vessel.mjs',oldText:'broken\n',newText:'export const segments=42;\n'}]});
  assert.equal((await call('read_working_file',{workingCopyId,draftVersion:0,path:'design/vessel.mjs'})).text,'export const segments = 12;\n');
  await assert.rejects(call('commit_working_copy',{workingCopyId,expectedDraftVersion:2,expectedHeadRevisionId:base,reportId:'unrelated',operationId:'wrong-review',intent:'test',summaries:[]}),/stale_review/);
  const receipt=await accept(fixed,'publish');
  assert.equal(store.getRevision(receipt.revisionId).state.source.commit,fixed.sourceCommit);
  const tampered=store.getRevision(receipt.revisionId).state;
  await assert.rejects(call('revert_revision',{branch:'main',expectedHeadRevisionId:receipt.revisionId,revisionId:base,
    intent:'Restore the early model',summaries:[],operationId:'unbound-restore'}),/source_history_unbound/);
  assert.throws(()=>store.importHistory({operationId:'fake-import',actor:'owner',branches:[],revisions:[{
    id:'forged',actor:'owner',createdAt:new Date().toISOString(),parentRevisionIds:[],completeness:'complete',state:tampered
  }]}),/verified working copy/);
  delete tampered.source;
  const rawCommit={branch:'main',expectedHeadRevisionId:receipt.revisionId,operationId:'bad',state:tampered};
  await assert.rejects(call('commit_changes',rawCommit),/unsupported_tool/);
  assert.equal((await (await http('commit_changes',rawCommit)).json()).error.code,'source_build_required');
});

test('independent sources merge and reconcile with actual checked heads; stale and conflicting writes preserve revisions',async t=>{
  const {call,base,store,accept}=await fixture(t);
  const opened=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'start'});
  const initial=await accept(opened,'attach');
  await call('create_branch',{name:'alt',fromRevisionId:initial.revisionId,operationId:'fork'});
  async function change(branch,path,tag) {
    const d=await call('open_working_copy',{branch,fromRevisionId:initial.revisionId,operationId:'open-'+tag});
    return call('edit_working_files',{workingCopyId:d.workingCopyId,expectedDraftVersion:0,operationId:'edit-'+tag,edits:[{op:'write',path,text:tag}]});
  }
  const one=await change('main','wall.mjs','west');
  const differently=await change('main','stair.mjs','open');
  const alt=await change('alt','design/vessel.mjs','export const segments = 14;');
  const a=await accept(one,'main-save'),b=await accept(alt,'alt-save');
  await assert.rejects(accept(differently,'stale'),/branch_conflict/);
  const next=await call('reconcile_working_copy',{workingCopyId:differently.workingCopyId,draftVersion:1,ontoRevisionId:a.revisionId,operationId:'reconcile'});
  assert.notEqual(next.workingCopyId,differently.workingCopyId);
  assert.deepEqual(next.changedPaths,['stair.mjs']);
  const review={sourceBranch:'alt',targetBranch:'main',expectedSourceHeadRevisionId:b.revisionId,expectedTargetHeadRevisionId:a.revisionId,operationId:'merge'};
  const plan=await call('prepare_merge',review);
  assert.deepEqual(plan.relatedDecisions,[]);
  assert.deepEqual(plan.roomIds,['observatory']);
  const other=await call('prepare_merge',{...review,operationId:'separate-proposal'});
  const declined=await call('decline_proposal',{planId:other.id,operationId:'decline',summary:'Keep the original vase',
    choices:[{summary:'Keep the silhouette',roomIds:['observatory']}]});
  const retried=await call('prepare_merge',review);
  assert.equal(retried.id,plan.id);
  assert.deepEqual(retried.relatedDecisions,[declined]);
  assert.deepEqual(plan.conflicts,[]);
  assert.equal(plan.validation.valid,true);
  assert.equal(plan.preview.status,'ready');
  const impact=reviewDesignChanges(store.getRevision(a.revisionId).state,plan.candidate);
  const accepted=await call('accept_proposal',{planId:plan.id,summary:'Adopt both changes',operationId:'accept-merge',intent:'Accept both design changes',
    summaries:[...impact.roomIds,...impact.shared?[null]:[]].map(roomId=>({roomId,text:'Accepted merged source.'}))});
  assert.deepEqual(store.getRevision(accepted.revisionId).parentRevisionIds,[a.revisionId,b.revisionId]);
  const decision=store.getDecision(accepted.decisionId);
  assert.equal(decision.mergedRevisionId,accepted.revisionId);
  assert.equal(decision.outcome,'accepted');
  assert.equal(decision.rationale,undefined);
});

test('only operator-registered historical bindings can adopt a legacy revision',async t=>{
  const {call,http,base,store,repository,accept}=await fixture(t);
  const metadata={version:1,baselineCommit:repository.initialCommit,parts:[]};
  const forged=store.getRevision(base).state;
  forged.importProvenance={sourceBindings:metadata};
  const rawCommit={branch:'main',expectedHeadRevisionId:base,operationId:'forged-bindings',state:forged};
  await assert.rejects(call('commit_changes',rawCommit),/unsupported_tool/);
  assert.equal((await (await http('commit_changes',rawCommit)).json()).error.code,'source_build_required');
  repository.bindingForRevision=id=>id===base?metadata:null;
  const draft=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'verified-bindings'});
  const accepted=await accept(draft,'adopt');
  const state=store.getRevision(accepted.revisionId).state;
  assert.deepEqual(state.importProvenance.sourceBindings,metadata);
  assert.equal(state.source.commit,metadata.baselineCommit);
});

test('restoring a record-only revision accepts the new records and rejects any changed scene geometry',async t=>{
  const digest=text=>createHash('sha256').update(text).digest('hex');
  // The first build of an older revision appended its validation version
  // after the room input and before generated mesh data.
  const oldScene=JSON.stringify({model:{rooms:[],placementValidationVersion:1,mesh:digest('vessel')},records:{}});
  const files={'index.html':digest('html'),'scene.json':digest(oldScene),'viewer.css':digest('css'),'viewer.js':digest('js')};
  const outputId=digest(JSON.stringify(files));
  let storedScene=oldScene;
  const hosted=createCloudflareSourceHost({
    projectId:'moss',id:'fixture',name:'fixture',artifacts:{},initialCommit:'a'.repeat(40),
    previewOrigin:'https://preview.invalid',previewSecret:'s'.repeat(32),retained:{get(){}},compute:{fetch(){}},
    bucket:{put(){},async get(path) {
      if (path==='turnkey-source/moss/manifests/'+outputId) return Response.json({files});
      if (path==='turnkey-source/moss/files/'+files['scene.json']) return {size:storedScene.length,body:new Response(storedScene).body};
    }},
  });
  const {call,base,store,repository,accept}=await fixture(t,(id,_preview,_view,{state})=>{
    const model={placementValidationVersion:1,rooms:[],mesh:digest(id==='restore-drift'?'drift':'vessel')};
    const sceneFingerprint=digest(state.records ? JSON.stringify({model,records:state.records}) : oldScene);
    return state.records ? {sceneFingerprint} : {sceneFingerprint,outputId};
  },undefined,{verifyRetainedPreview:async()=>true,retainedSceneWithRecords:hosted.retainedSceneWithRecords});
  repository.recordsIndependent=async()=>true;
  const open=(fromRevisionId,operationId)=>call('open_working_copy',{branch:'main',fromRevisionId,operationId});
  const initial=await accept(await open(base,'start'),'initial');
  const draft=await open(initial.revisionId,'second');
  const record={id:'diameter',roomId:'observatory',normalizedMm:300,classification:'measured'};
  const measured=await accept(await call('edit_working_model',{workingCopyId:draft.workingCopyId,
    expectedDraftVersion:0,operationId:'measure',edits:[{type:'add_measurement',record}]}),'accept-measurement');
  const target=store.getRevision(measured.revisionId).state;
  assert.equal(target.source.build.outputId,outputId);
  const next=await open(measured.revisionId,'third');
  const current=await accept(await call('edit_working_files',{workingCopyId:next.workingCopyId,expectedDraftVersion:0,
    operationId:'edit',edits:[{op:'write',path:'design/vessel.mjs',text:'export const segments=16;'}]}),'publish-edit');
  const restore=operationId=>call('revert_revision',{branch:'main',revisionId:measured.revisionId,
    expectedHeadRevisionId:current.revisionId,operationId,intent:'Restore survey',summaries:[{roomId:'observatory',text:'Restore the vessel.'}]});
  await assert.rejects(restore('drift'),/source_rebuild_mismatch/);
  storedScene=oldScene+' ';
  await assert.rejects(restore('damaged'),/source_rebuild_mismatch/);
  storedScene=oldScene;
  const restored=store.getRevision((await restore('exact')).revisionId).state;
  assert.deepEqual(restored.records,{measurements:[record]});
  assert.notEqual(restored.source.build.sceneFingerprint,target.source.build.sceneFingerprint);
});

test('a restored head retains its source entrypoints when the host has no project-specific defaults',async t=>{
  const {call,base,store,repository,accept}=await fixture(t);
  const first=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'start'});
  const accepted=await accept(first,'attach');
  repository.entrypoints=[];
  const reopened=await call('open_working_copy',{branch:'main',fromRevisionId:accepted.revisionId,operationId:'reopen'});
  assert.deepEqual(reopened.entrypoints,['design/vessel.mjs']);
  const receipt=await accept(reopened,'save-restored');
  assert.deepEqual(store.getRevision(receipt.revisionId).state.source.entrypoints,reopened.entrypoints);
});

test('a draft can introduce catalog geometry and repair incomplete typed inputs before acceptance',async t=>{
  const {call,http,base,store,accept}=await fixture(t);
  const draft=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open-edit-inputs'});
  const mutation={workingCopyId:draft.workingCopyId,expectedDraftVersion:0,operationId:'input1'};
  assert.equal((await http('set_working_inputs',{...mutation,components:{source:{commit:'invalid'}}})).status,400);
  const catalog={assets:[{id:'seat',name:'Seat',placementEnvelope:{support:'floor',minMm:[-100,-100,0],maxMm:[100,100,400]}}]};
  await assert.rejects(call('set_working_inputs',{...mutation,components:{catalog}}),/unsupported_tool/);
  const changed=await (await http('set_working_inputs',{...mutation,components:{catalog}})).json();
  const read=await call('read_working_input',{workingCopyId:draft.workingCopyId,draftVersion:changed.draftVersion,component:'catalog',group:'assets',id:'seat'});
  assert.equal(read.value.name,'Seat');
  assert.equal((await call('read_working_input',{workingCopyId:draft.workingCopyId,draftVersion:0,component:'catalog'})).value,null);
  assert.equal(store.getRevision(base).state.catalog,undefined);
  const receipt=await accept(changed,'publish-inputs');
  assert.equal(store.getRevision(receipt.revisionId).state.catalog.assets[0].id,'seat');
});


test('merge and restore refuse a provider that returns a draft preview to their strict build request',async t=>{
  const strictRequests=[];
  const {call,base,accept,store}=await fixture(t,(id,draftPreview)=>{
    if (!id.startsWith('merge-') && !id.startsWith('restore-')) return {};
    strictRequests.push([id,draftPreview]);
    return {draftPreview:true};
  });
  const first=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open-strict'});
  const main=await accept(first,'strict-initial');
  await call('create_branch',{name:'draft-option',fromRevisionId:main.revisionId,operationId:'strict-fork'});
  const opened=await call('open_working_copy',{branch:'draft-option',fromRevisionId:main.revisionId,operationId:'strict-open-option'});
  const edited=await call('edit_working_files',{workingCopyId:opened.workingCopyId,expectedDraftVersion:0,operationId:'strict-edit',
    edits:[{op:'write',path:'design/vessel.mjs',text:'export const segments=16;'}]});
  const option=await accept(edited,'strict-option');
  await assert.rejects(call('prepare_merge',{sourceBranch:'draft-option',targetBranch:'main',expectedSourceHeadRevisionId:option.revisionId,
    expectedTargetHeadRevisionId:main.revisionId,operationId:'strict-merge'}),/strict build/);
  await assert.rejects(call('revert_revision',{branch:'draft-option',revisionId:main.revisionId,expectedHeadRevisionId:option.revisionId,
    operationId:'strict-restore',intent:'Restore original',summaries:[]}),/strict build/);
  assert.deepEqual(strictRequests,[['merge-strict-merge',false],['restore-strict-restore',false]]);
  assert.equal(store.listBranches().find(branch=>branch.name==='draft-option').headRevisionId,option.revisionId);
});

test('MCP revision, event and branch sync retain the reviewed room ID for source geometry',async t=>{
  const {call,http,base,accept}=await fixture(t);
  const docs=await call('get_model_documentation',{topic:'revisions'});
  assert.match(docs.text,/affectedObjectIds/);
  const open=(fromRevisionId,operationId)=>call('open_working_copy',{branch:'main',fromRevisionId,operationId});
  const initial=await accept(await open(base,'attach'),'baseline');
  const {cursor}=await (await http('get_branch_snapshot',{branch:'main'})).json();
  const {workingCopyId}=await open(initial.revisionId,'open');
  const edited=await call('edit_working_files',{workingCopyId,expectedDraftVersion:0,operationId:'shape',
    edits:[{op:'write',path:'design/vessel.mjs',text:'export const segments = 24;\n'}]});
  const report=await call('review_working_copy',{workingCopyId,draftVersion:edited.draftVersion});
  assert.deepEqual(report.roomIds,['observatory']);
  assert.equal(report.shared,false);
  const {revisionId}=await accept(edited,'publish');
  const revision=await call('get_project_revision',{revisionId});
  const {events}=await (await http('list_project_events',{})).json();
  const {changes}=await (await http('get_branch_changes',{branch:'main',cursor,includePatch:true})).json();
  for (const record of [revision,events.at(-1),changes[0],changes[0].patch.revision]) {
    assert.equal(record.revisionId??record.id,revisionId);
    assert.deepEqual(record.affectedObjectIds,['observatory']);
  }

  const next=await open(revisionId,'reopen');
  const refactor=await call('edit_working_files',{workingCopyId:next.workingCopyId,expectedDraftVersion:0,operationId:'refactor',
    edits:[{op:'write',path:'helpers.mjs',text:'export {};\n'}]});
  const saved=await accept(refactor,'publish-refactor');
  assert.deepEqual((await call('get_project_revision',{revisionId:saved.revisionId})).affectedObjectIds,[]);
});

test('batch file reads pin a private draft version and bound each encoded entry',async t=>{
  const {call,base}=await fixture(t);
  const {inputSchema}=await call('get_model_documentation',{topic:'tool/read_working_files'});
  assert.deepEqual(inputSchema.required,['projectId','workingCopyId','draftVersion','paths']);
  assert.equal(inputSchema.properties.paths.maxItems,16);
  assert.match((await call('get_model_documentation',{topic:'source_authoring'})).text,/read_working_files/);
  const {workingCopyId}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'batch'});
  const paths=['design/vessel.mjs','note.txt','empty.txt','escaped.txt','large.txt'];
  const texts=['é','batch note','','\n'.repeat(8300),'x'.repeat(17000)];
  const {draftVersion,sourceCommit}=await call('edit_working_files',{workingCopyId,expectedDraftVersion:0,operationId:'seed',
    edits:paths.map((path,i)=>({op:'write',path,text:texts[i]}))});
  await call('edit_working_files',{workingCopyId,expectedDraftVersion:draftVersion,operationId:'advance',
    edits:[{op:'write',path:paths[0],text:'different'}]});
  const read=(list,user)=>call('read_working_files',{workingCopyId,draftVersion,paths:list},user);
  assert.deepEqual(await read(paths),{sourceCommit,files:paths.map((path,i)=>({
    path,byteLength:Buffer.byteLength(texts[i]),...i<3?{text:texts[i]}:{readIndividually:true}
  }))});
  await assert.rejects(read(paths,'another'),/working_copy_not_found/);
  await assert.rejects(read(['note.txt','note.txt']),/invalid_source_batch/);
  await assert.rejects(read(['note.txt','../outside']),/invalid_source_path/);
  await assert.rejects(read(['note.txt','absent']),/source_not_found/);
  await assert.rejects(read([]),/Too few items/);
  await assert.rejects(read(Array.from({length:17},(_,i)=>'p'+i)),/Too many items/);
});

test('Git reads frame binary blobs and symlink text without following links or reading oversized bodies',async t=>{
  const {git,dir,repository}=await fixture(t);
  const binary=Buffer.from([0,255,10,0,10]),target='design/vessel.mjs';
  await writeFile(join(dir,'odd name'),binary);
  await writeFile(join(dir,'link text'),target);
  git(['add','odd name','link text']);
  const link=git(['rev-parse',':link text']);
  git(['update-index','--add','--cacheinfo','120000,'+link+',link']);
  git(['-c','user.name=fixture','-c','user.email=fixture@example.test','commit','-m','binary']);
  const ref=git(['rev-parse','HEAD']);
  const [first,large,symlink,last]=await repository.readFiles(ref,['odd name',target,'link','link text'],20);
  assert.deepEqual(first,{byteLength:binary.length,bytes:binary});
  assert.deepEqual(large,{byteLength:Buffer.byteLength('export const segments = 12;\n')});
  assert.deepEqual(symlink,{byteLength:target.length,bytes:Buffer.from(target)});
  assert.deepEqual(last,symlink);
  await assert.rejects(repository.readFiles(ref,['odd name','design'],20),{code:'source_not_found'});
});

test('hosted batch reads share one checked handle, preserve order and skip large buffers',async t=>{
  const {call,base,repository}=await fixture(t);
  const {workingCopyId,draftVersion,sourceCommit}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const paths=Array.from({length:16},(_,i)=>'file-'+i);
  let selected=repository.id,opens=0,checks=0,reads=0,disposed=0,active=0,peak=0,buffered=0;
  const artifacts={get(){
    opens++;
    let pending=0;
    return {
      info(){checks++;return {id:selected};},
      async readFile({ref,path}){
        assert.equal(ref,sourceCommit);
        reads++;
        pending++;
        peak=Math.max(peak,++active);
        if(path!=='absent') await new Promise(resolve=>setImmediate(resolve));
        active--;
        pending--;
        if(path==='absent') return null;
        const blob=new Blob([path==='file-3'?'x'.repeat(17000):path]);
        if(blob.size>16384) blob.arrayBuffer=()=>{buffered++;return new ArrayBuffer(blob.size);};
        return blob;
      },
      [Symbol.dispose](){assert.equal(pending,0);disposed++;}
    };
  }};
  Object.assign(repository,createArtifactsSourceRepository({artifacts,id:selected,name:selected,initialCommit:sourceCommit,git:assert.fail}));
  const read=(paths,user)=>call('read_working_files',{workingCopyId,draftVersion,paths},user);
  await assert.rejects(read(paths,'other'),/working_copy_not_found/);
  await assert.rejects(read(['x','./bad']),/invalid_source_path/);
  assert.equal(opens,0);
  assert.deepEqual((await read(paths)).files,paths.map(path=>path==='file-3'
    ? {path,byteLength:17000,readIndividually:true} : {path,byteLength:path.length,text:path}));
  assert.deepEqual({opens,checks,reads,disposed,peak,buffered},{opens:1,checks:1,reads:16,disposed:1,peak:4,buffered:0});
  await assert.rejects(read(['absent','other']),/source_not_found/);
  assert.equal(disposed,2);
  selected='different';
  await assert.rejects(read(paths),/source_repository_mismatch/);
  assert.deepEqual([reads,checks,disposed],[18,3,3]);
});

test('a batch-capable source repository receives one validated list and the byte limit',async t=>{
  const {call,base,repository}=await fixture(t);
  const {workingCopyId,draftVersion,sourceCommit}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const paths=['image.bin','long.txt'];
  const seen=[];
  repository.readFiles=async (...args)=>{
    seen.push(args);
    return [{byteLength:2,bytes:Uint8Array.of(0,1)},{byteLength:20000}];
  };
  const read=(paths)=>call('read_working_files',{workingCopyId,draftVersion,paths});
  await assert.rejects(read(['ok','./bad']),/invalid_source_path/);
  assert.deepEqual(await read(paths),{sourceCommit,files:[
    {path:'image.bin',byteLength:2,binary:true},{path:'long.txt',byteLength:20000,readIndividually:true}
  ]});
  assert.deepEqual(seen,[[sourceCommit,paths,16*1024]]);
});

test('MCP can read, edit and move a long path returned by search', async t => {
  const {call,base,repository}=await fixture(t);
  const path=('x'.repeat(127)+'/').repeat(15)+'p'.repeat(124)+'.mjs';
  assert.equal(path.length,2048);
  const baselineCommit=await repository.edit(repository.initialCommit,[{op:'write',path,text:'searchable text'}]);
  repository.bindingForRevision=()=>({baselineCommit});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'long-path'});
  const version={workingCopyId,draftVersion};
  const {matches}=await call('search_working_files',{...version,query:'searchable',directory:path.slice(0,path.lastIndexOf('/'))});
  assert.equal(matches[0].path,path);
  const file=await call('read_working_file',{...version,path:matches[0].path,startLine:matches[0].line});
  assert.equal(file.text,'searchable text');
  const batch=await call('read_working_files',{...version,paths:[path]});
  assert.equal(batch.files[0].text,file.text);
  const to=path.replace(/p.mjs$/, 'z.mjs');
  const moved=await call('edit_working_files',{workingCopyId,expectedDraftVersion:draftVersion,operationId:'long-move',
    edits:[{op:'replace',path,oldText:file.text,newText:'revised text'},{op:'move',from:path,to}]});
  const updated=await call('read_working_file',{workingCopyId,draftVersion:moved.draftVersion,path:to});
  assert.equal(updated.text,'revised text');
  await assert.rejects(call('read_working_file',{...version,path:path+'x'}),/invalid_arguments/);
});

const cameraJpeg={data:'/9j/2Q==',mimeType:'image/jpeg',width:640,height:480};

test('MCP reopens an unchanged private draft image, revalidates review and recompiles edits',async t=>{
  const runtimeDigest='e'.repeat(64),sceneFingerprint='d'.repeat(64);
  let builds=0,renders=0,checks=0;
  const {call,base}=await fixture(t,()=>{
    builds++;
    return {runtimeDigest,sceneFingerprint,strictValidated:true};
  },runtimeDigest,{
    shareUnrenderedPreviews:true,async verifyRetainedPreview({outputId,sceneFingerprint:actual}) {
      checks++;
      return /^[a-f0-9]{64}$/.test(outputId)&&actual===sceneFingerprint;
    },
    async renderStill(){renders++;return cameraJpeg;}
  });
  const open=operationId=>call('open_working_copy',{branch:'main',fromRevisionId:base,operationId});
  const preview=({workingCopyId,draftVersion})=>call('preview_working_copy',{workingCopyId,draftVersion,view:{includeStill:true}});
  const first=await preview(await open('first'));
  const next=await open('second');
  const image=await preview(next);
  assert.equal(image.profile.reusedBuildFrom,'draft');
  assert.equal(image.profile.reusedStill,true);
  assert.notEqual(image.previewId,first.previewId);
  assert.equal(image.outputId,first.outputId);
  assert.deepEqual(image.still,first.still);
  assert.deepEqual({checks,builds,renders},{checks:1,builds:1,renders:1});
  const {workingCopyId,draftVersion}=next;
  await call('review_working_copy',{workingCopyId,draftVersion});
  assert.equal(builds,2);
  const edited=await call('edit_working_files',{workingCopyId,expectedDraftVersion:draftVersion,operationId:'edit',
    edits:[{op:'replace',path:'design/vessel.mjs',oldText:'12',newText:'13'}]});
  assert.notEqual((await preview(edited)).outputId,first.outputId);
  assert.deepEqual({checks,builds,renders},{checks:1,builds:3,renders:2});
});

test('each camera gets its own still while only the compiler validates the shared scene',async t=>{
  const builds=[],renders=[],runtimeDigest='f'.repeat(64);
  const {call,base,accept,store}=await fixture(t,(_,draftPreview,view,{cacheOwner})=>{
    builds.push({draftPreview,view,cacheOwner});
    return {strictValidated:true,runtimeDigest,profile:{elapsedMs:12},renderWarnings:[{kind:'coplanar_overlap'}]};
  },runtimeDigest,{shareUnrenderedPreviews:true,async renderStill(request){
    renders.push(request);
    return {...cameraJpeg,profile:{elapsedMs:3}};
  }});
  const draft=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const {workingCopyId,draftVersion}=draft;
  const preview=(view,user)=>call('preview_working_copy',{workingCopyId,draftVersion,view},user);
  const left={roomId:'observatory',includeStill:true,orbitDeg:-45};
  const right={...left,orbitDeg:45};
  const [a,b,c,d]=await Promise.all([preview(left),preview(right),preview(left),preview({})]);
  assert.equal(builds.length,1);
  assert.deepEqual(builds[0].view,{});
  assert.equal(renders.length,2);
  assert.deepEqual(renders.map(r=>r.orbitDeg).sort((a,b)=>a-b),[-45,45]);
  assert.ok(renders.every(r=>r.outputId===d.outputId && r.roomId===left.roomId && r.cacheOwner===builds[0].cacheOwner));
  assert.equal(builds[0].cacheOwner,JSON.stringify([null,'owner']));
  assert.deepEqual(a,c);
  assert.equal(new Set([a.previewId,b.previewId,d.previewId]).size,3);
  assert.deepEqual(a.still,{mimeType:'image/jpeg',width:640,height:480});
  assert.deepEqual(a.renderWarnings,d.renderWarnings);
  assert.deepEqual(a.profile.render,{elapsedMs:3});
  assert.equal(d.still,undefined);
  assert.doesNotMatch(d.viewerUrl,/scope=/);
  assert.equal(a.viewerUrl,d.viewerUrl+'?scope=room%2Fobservatory&orbitDeg=-45');
  assert.equal(b.viewerUrl,d.viewerUrl+'?scope=room%2Fobservatory&orbitDeg=45');
  assert.deepEqual(await preview(left),a);
  await assert.rejects(preview(left,'other'),/working_copy_not_found/);
  await assert.rejects(preview({...left,roomId:'missing'}),/invalid_view/);
  assert.equal(renders.length,2);
  const house=await preview({includeStill:true});
  assert.equal(house.profile.reusedBuildFrom,'preview');
  assert.equal(renders[2].roomId,undefined);
  const accepted=await accept(draft,'accept');
  const saved=store.getRevision(accepted.revisionId).state.source.build;
  assert.equal(saved.outputId,d.outputId);
  assert.doesNotMatch(saved.viewerUrl,/scope=/);
  assert.equal(saved.still,undefined);
  assert.equal(builds.length,1);
});

test('rendering a room draft preserves warnings and isolation across rooms, versions and clean builds',async t=>{
  const builds=[],renders=[];
  const {call,base}=await fixture(t,(_,draftPreview,view,{cleanBuild})=>{
    builds.push({view,draftPreview,cleanBuild});
    if(!draftPreview || cleanBuild) return {strictValidated:true,...(view.includeStill?{still:cameraJpeg}:{})};
    const outputId=(view.roomId==='annex'?'b':'c').repeat(64);
    return {draftPreview:true,draftRoomId:view.roomId,outputId,viewerUrl:'/draft/'+outputId,diagnostics:[{message:'Draft only'}]};
  },undefined,{shareUnrenderedPreviews:true,roomDrafts:true,async renderStill(request){
    renders.push(request);
    return {...cameraJpeg,strictValidated:true,outputId:'untrusted',draftRoomId:'unknown'};
  }});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const preview=(view,version=draftVersion)=>call('preview_working_copy',{workingCopyId,draftVersion:version,view});
  const camera={roomId:'observatory',includeStill:true};
  const a=await preview(camera),b=await preview({...camera,orbitDeg:180}),c=await preview({...camera,roomId:'annex'});
  assert.equal(a.outputId,b.outputId);
  assert.notEqual(a.outputId,c.outputId);
  assert.equal(a.draftRoomId,camera.roomId);
  assert.deepEqual(b.diagnostics,[{message:'Draft only'}]);
  assert.equal(b.strictValidated,undefined);
  assert.equal(builds.length,2);
  assert.equal(renders.length,3);
  await call('review_working_copy',{workingCopyId,draftVersion});
  assert.equal(builds[2].draftPreview,false);
  for(let i=0;i<2;i++) {
    const clean=await preview({...camera,cleanBuild:true});
    assert.equal(clean.draftRoomId,undefined);
    assert.equal(clean.still.mimeType,'image/jpeg');
  }
  assert.equal(builds.filter(build=>build.cleanBuild).length,2);
  assert.equal(renders.length,3);
  const next=await call('edit_working_files',{workingCopyId,expectedDraftVersion:0,operationId:'edit',
    edits:[{op:'replace',path:'design/vessel.mjs',oldText:'12',newText:'13'}]});
  const edited=await preview(camera,next.draftVersion);
  assert.notEqual(edited.previewId,a.previewId);
  assert.equal(builds.length,6);
  assert.equal(renders.length,4);
});

test('failed stills keep the scene available for retry and missing files fall back to a combined build',async t=>{
  let builds=0,renders=0;
  const {call,base}=await fixture(t,(_,draftPreview,view)=>{
    builds++;
    return {...(draftPreview?{draftPreview:true}:{}),...(view.includeStill?{still:cameraJpeg}:{})};
  },undefined,{shareUnrenderedPreviews:true,async renderStill(){
    switch(++renders) {
      case 1:throw Error('Private renderer detail');
      case 2:return {...cameraJpeg,data:''};
      case 3:return cameraJpeg;
      default:return null;
    }
  }});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const preview=orbitDeg=>call('preview_working_copy',{workingCopyId,draftVersion,view:{includeStill:true,roomId:'annex',orbitDeg}});
  for(let i=0;i<2;i++) {
    const result=await preview(0);
    assert.equal(result.status,'failed');
    assert.doesNotMatch(JSON.stringify(result),/Private renderer detail/);
  }
  const ready=await preview(0);
  assert.equal(ready.status,'ready');
  assert.equal(builds,1);
  assert.equal(renders,3);
  const fallback=await preview(45);
  assert.equal(fallback.still.mimeType,'image/jpeg');
  assert.equal(builds,2);
  assert.deepEqual(await preview(45),fallback);
  assert.equal(renders,4);
});

test('retained stills respect the runtime and room detail settings and leave unknown options to the host',async t=>{
  const {call,base,store,sql,transaction,repository}=await fixture(t);
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const view={roomId:'observatory',includeStill:true};
  const builds=[];
  let renders=0;
  const service=(digest,detail)=>createSourceWorkingCopies({
    store,sql,transaction,repository,roomDrafts:true,shareUnrenderedPreviews:true,
    runtimeDigest:digest.repeat(64),draftDetail:{shelf:{maxTextureSize:detail}},
    async build({view}) {
      builds.push(view);
      return {status:'ready',draftPreview:true,draftRoomId:view.roomId,viewerUrl:'/example',outputId:digest.repeat(64),
        ...(view.includeStill?{still:cameraJpeg}:{})};
    },
    async renderStill(){renders++;return cameraJpeg;}
  });
  const render=(host,options=view)=>host.preview({workingCopyId,draftVersion,view:options},{actor:'owner'});
  const saved=await render(service('a',512));
  assert.deepEqual(await render(service('a',512)),saved);
  assert.notEqual((await render(service('b',512))).previewId,saved.previewId);
  const current=service('b',256);
  await render(current);
  assert.equal(renders,3);
  assert.equal(builds.length,3);
  const other={...view,futureCameraSetting:2};
  await render(current,other);
  assert.deepEqual(builds[3],other);
  assert.equal(renders,3);
});

test('a camera can use the unchanged published scene without attesting a new draft for review',async t=>{
  const runtimeDigest='e'.repeat(64),sceneFingerprint='a'.repeat(64);
  let builds=0;
  const {call,base,accept,store}=await fixture(t,()=>{
    builds++;
    return {runtimeDigest,sceneFingerprint,strictValidated:true};
  },runtimeDigest,{shareUnrenderedPreviews:true,retainedSceneFingerprint:async()=>sceneFingerprint,
    renderStill:async()=>({...cameraJpeg,strictValidated:true})});
  const open=(fromRevisionId,operationId)=>call('open_working_copy',{branch:'main',fromRevisionId,operationId});
  const {revisionId}=await accept(await open(base,'first'),'publish');
  const saved=store.getRevision(revisionId).state.source.build;
  const {workingCopyId,draftVersion}=await open(revisionId,'reopen');
  const image=await call('preview_working_copy',{workingCopyId,draftVersion,view:{includeStill:true}});
  assert.equal(image.profile.reusedBuildFrom,'revision');
  assert.equal(image.outputId,saved.outputId);
  assert.equal(image.still.mimeType,'image/jpeg');
  assert.equal(builds,1);
  await call('review_working_copy',{workingCopyId,draftVersion});
  assert.equal(builds,2);
});

test('MCP returns a fast draft before strict validation and shares that check with review',async t=>{
  const events=[];
  t.mock.method(console,'info',entry=>{if(entry.event==='source_preview') events.push(entry);});
  const tasks=[],builds=[],started=Promise.withResolvers(),finish=Promise.withResolvers();
  const {call,base,store,sql}=await fixture(t,async(id,draftPreview,view,{deferValidation,continuationId})=>{
    builds.push({draftPreview,deferValidation,view,continuationId});
    if(!draftPreview) {
      started.resolve();
      await finish.promise;
      return {strictValidated:true,outputId:'strict'};
    }
    // Even a provider claiming strict validation cannot promote a fast draft.
    return {strictValidated:true,outputId:deferValidation?'fast':'ordinary',continuationId};
  },undefined,{logSourcePerformance:true,waitUntil:task=>tasks.push(task),shareUnrenderedPreviews:true});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const version={workingCopyId,draftVersion},view={backgroundValidation:true};
  assert.match((await call('get_model_documentation',{topic:'source_authoring'})).text,/backgroundValidation/);
  await assert.rejects(call('preview_working_copy',{...version,view:{backgroundValidation:'true'}}),/invalid_arguments/);
  await assert.rejects(call('preview_working_copy',{...version,view,continuationId:'client'}),/invalid_arguments/);
  await assert.rejects(call('preview_working_copy',{...version,view,skipHandoff:true}),/invalid_arguments/);
  await assert.rejects(call('review_working_copy',{...version,continuationId:'client'}),/invalid_arguments/);
  await assert.rejects(call('preview_working_copy',{...version,view:{...view,cleanBuild:true}}),/invalid_view/);
  const result=await call('preview_working_copy',{...version,view});
  assert.equal(result.outputId,'fast');
  assert.equal(result.status,'ready');
  assert.equal(result.validation.status,'pending');
  assert.equal(result.reportId,undefined);
  await started.promise;
  try {
    const orbit=await call('preview_working_copy',{...version,view:{...view,roomId:'annex',orbitDeg:90}});
    assert.match(orbit.viewerUrl,/orbitDeg=90/);
    assert.equal(orbit.validation.status,'pending');
    assert.equal(tasks.length,1);
    assert.equal((await call('get_working_copy',{workingCopyId})).validation.status,'pending');
    await assert.rejects(call('get_working_copy',{workingCopyId},'other'),/working_copy_not_found/);
  } finally {finish.resolve();}
  const [report]=await Promise.all([call('review_working_copy',version),...tasks]);
  assert.equal(report.outputId,'strict');
  assert.ok(report.reportId);
  assert.deepEqual(events.filter(e=>e.mode==='deferred').map(e=>e.scene),['build','cache']);
  assert.deepEqual(events.filter(e=>e.mode==='background').map(e=>e.scene),['build']);
  assert.equal(events.filter(e=>e.mode==='review').length,1);
  const {continuationId}=builds[0];
  assert.match(continuationId,/^[0-9a-f-]{36}$/);
  assert.deepEqual(builds,[
    {draftPreview:true,deferValidation:true,view:{},continuationId},
    {draftPreview:false,deferValidation:undefined,view:{},continuationId}
  ]);
  const records=[result,report,events,sql.exec('SELECT * FROM source_builds'),sql.exec('SELECT * FROM source_reports')];
  assert.doesNotMatch(JSON.stringify(records),new RegExp('continuationId|'+continuationId));
  assert.equal((await call('get_working_copy',{workingCopyId})).validation.status,'passed');
  assert.equal((await call('preview_working_copy',{...version,view})).validation.status,'passed');
  assert.equal(tasks.length,1);
  assert.equal(store.listBranches()[0].headRevisionId,base);
});

test('an immediate review takes its queued continuation once, even after joined previews',async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers(),ids=[];
  const {call,base,source}=await fixture(t,async(_,draftPreview,view,{continuationId})=>{
    ids.push(continuationId);
    if(draftPreview) return {draftPreview:true};
    if(ids.length===2) {
      started.resolve();
      await release.promise;
    } else if(continuationId) return {status:'failed',diagnostics:['first check failed']};
    return {strictValidated:true};
  },undefined,{shareUnrenderedPreviews:true,renderStill:async()=>cameraJpeg});
  const open=async operationId=>{
    const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId});
    return {workingCopyId,draftVersion};
  };
  const preview=version=>call('preview_working_copy',{...version,view:{backgroundValidation:true,includeStill:true}});
  await preview(await open('first'));
  await started.promise; // Hold the queue so the explicit review deterministically starts first.
  try {
    const version=await open('second');
    const [a,b]=await Promise.all([preview(version),preview(version)]);
    assert.equal(a.previewId,b.previewId);
    assert.equal(a.validation.status,'pending');
    await assert.rejects(call('review_working_copy',version,'other'),/working_copy_not_found/);
    await call('preview_working_copy',{...version,view:{cleanBuild:true}});
    await assert.rejects(call('review_working_copy',version),/first check failed/);
    assert.ok((await call('review_working_copy',version)).reportId);
  } finally {
    release.resolve();
    await source.drainValidations();
  }
  const [first,,second]=ids;
  assert.ok(first && second && first!==second);
  assert.deepEqual(ids,[first,first,second,undefined,second,undefined]);
});

test('fresh deferred views skip all captures during and after an explicit review',async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers(),ids=[];
  const {call,base,source}=await fixture(t,async(_,draftPreview,view,{continuationId,skipHandoff})=>{
    ids.push(continuationId);
    assert.equal(skipHandoff,draftPreview?true:undefined);
    if(draftPreview) return {draftPreview:true,skipHandoff,...(view.includeStill?{still:cameraJpeg}:{})};
    started.resolve();
    await release.promise;
    return {strictValidated:true};
  },undefined,{shareUnrenderedPreviews:true});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const version={workingCopyId,draftVersion},view={backgroundValidation:true};
  const review=call('review_working_copy',version);
  await started.promise;
  try {
    assert.equal((await call('preview_working_copy',{...version,view})).validation.status,'pending');
  } finally {
    release.resolve();
    await review;
    await source.drainValidations();
  }
  const still=await call('preview_working_copy',{...version,view:{...view,includeStill:true}});
  assert.equal(still.validation.status,'passed');
  assert.equal(still.skipHandoff,undefined);
  assert.deepEqual(ids,[undefined,undefined,undefined]);
});

test('a validated scene needs a review report but no capture from a later fast preview',async t=>{
  const calls=[];
  const {call,base,source}=await fixture(t,(_,draftPreview,view,{deferValidation,continuationId,skipHandoff})=>{
    calls.push({deferValidation,continuationId,skipHandoff});
    return deferValidation?{draftPreview:true}:{strictValidated:true};
  },undefined,{shareUnrenderedPreviews:true});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const version={workingCopyId,draftVersion};
  await call('preview_working_copy',version);
  const fast=await call('preview_working_copy',{...version,view:{backgroundValidation:true}});
  assert.equal(fast.validation.status,'pending');
  await source.drainValidations();
  assert.ok((await call('review_working_copy',version)).reportId);
  assert.deepEqual(calls,[
    {deferValidation:undefined,continuationId:undefined,skipHandoff:undefined},
    {deferValidation:true,continuationId:undefined,skipHandoff:true}
  ]);
});

test('a pending or failed background check skips new captures and permits an explicit retry',async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers(),drafts=[],reviews=[];
  const {call,base,source}=await fixture(t,async(_,draftPreview,view,{continuationId,skipHandoff})=>{
    if(draftPreview) {
      assert.equal(skipHandoff,drafts.length?true:undefined);
      drafts.push(continuationId);
      return {draftPreview:true,...(view.includeStill?{still:cameraJpeg}:{})};
    }
    reviews.push(continuationId);
    if(reviews.length===1) {
      started.resolve();
      await release.promise;
      return {status:'failed',diagnostics:['try again']};
    }
    return {strictValidated:true};
  });
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const version={workingCopyId,draftVersion};
  const preview=view=>call('preview_working_copy',{...version,view:{backgroundValidation:true,...view}});
  assert.equal((await preview()).validation.status,'pending');
  await started.promise;
  try {
    assert.equal((await preview({includeStill:true})).validation.status,'pending');
  } finally {
    release.resolve();
    await source.drainValidations();
  }
  assert.equal((await preview({includeStill:false})).validation.status,'failed');
  assert.ok((await call('review_working_copy',version)).reportId);
  assert.equal((await preview()).validation.status,'passed');
  assert.ok(drafts[0]);
  assert.deepEqual(drafts,[drafts[0],undefined,undefined]);
  assert.deepEqual(reviews,[drafts[0],undefined]);
});

test('a failed render cannot confer its continuation through SQL or another draft',async t=>{
  const runtimeDigest='b'.repeat(64),ids=[];
  const {call,base,source}=await fixture(t,(_,draftPreview,view,{continuationId})=>{
    ids.push(continuationId);
    return {runtimeDigest,sceneFingerprint:'c'.repeat(64),draftPreview};
  },runtimeDigest,{shareUnrenderedPreviews:true,verifyRetainedPreview:async()=>true,
    renderStill:async()=>{throw Error('render failed');}});
  const open=async operationId=>{
    const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId});
    return {workingCopyId,draftVersion,view:{backgroundValidation:true}};
  };
  const draft=await open('first');
  const failed=await call('preview_working_copy',{...draft,view:{...draft.view,includeStill:true}});
  assert.equal(failed.status,'failed');
  assert.ok(ids[0]);
  assert.equal((await call('preview_working_copy',draft)).validation.status,'pending');
  await source.drainValidations();
  const reused=await call('preview_working_copy',await open('second'));
  await source.drainValidations();
  assert.equal(reused.profile.reusedBuildFrom,'draft');
  assert.deepEqual(ids,[ids[0],undefined,undefined]);
});

test('a failed background review leaves the draft visible and its version isolated',async t=>{
  const tasks=[];
  const {call,base,store}=await fixture(t,(id,draftPreview,view,{deferValidation})=>{
    if(!draftPreview) return {status:'failed',diagnostics:[{message:'Bad placement'}]};
    return {draftPreview:true,outputId:deferValidation?'fast':'standard'};
  },undefined,{waitUntil:task=>tasks.push(task),shareUnrenderedPreviews:true});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const version={workingCopyId,draftVersion},fast={...version,view:{backgroundValidation:true}};
  assert.equal((await call('preview_working_copy',fast)).outputId,'fast');
  await Promise.all(tasks);
  assert.deepEqual((await call('get_working_copy',{workingCopyId})).validation,
    {status:'failed',code:'source_build_incomplete',message:'Bad placement'});
  assert.equal((await call('preview_working_copy',fast)).validation.status,'failed');
  assert.equal((await call('preview_working_copy',version)).outputId,'standard');
  await assert.rejects(call('review_working_copy',version),/Bad placement/);
  await assert.rejects(call('commit_working_copy',{workingCopyId,expectedDraftVersion:draftVersion,expectedHeadRevisionId:base,
    reportId:'fast',operationId:'commit',intent:'Check',summaries:[]}),/Bad placement/);
  await call('edit_working_files',{workingCopyId,expectedDraftVersion:draftVersion,operationId:'edit',
    edits:[{op:'write',path:'design/vessel.mjs',text:'broken'}]});
  assert.equal((await call('get_working_copy',{workingCopyId})).validation,undefined);
  assert.equal((await call('preview_working_copy',{...fast,draftVersion:1})).status,'failed');
  assert.equal(tasks.length,1);
  assert.equal(store.listBranches()[0].headRevisionId,base);
});

test('a room camera skips capture even when the host compiles the whole house',async t=>{
  const calls=[];
  const {call,base,source}=await fixture(t,(_,draftPreview,view,{continuationId,skipHandoff})=>{
    calls.push({view,continuationId,skipHandoff});
    return draftPreview?{draftPreview:true}:{strictValidated:true};
  },undefined,{shareUnrenderedPreviews:true});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  await call('preview_working_copy',{workingCopyId,draftVersion,view:{roomId:'annex',backgroundValidation:true}});
  await source.drainValidations();
  assert.deepEqual(calls,[
    {view:{},continuationId:undefined,skipHandoff:true},
    {view:{},continuationId:undefined,skipHandoff:undefined}
  ]);
});

test('finishing a background room check cannot certify a newer edit',async t=>{
  const tasks=[],started=Promise.withResolvers(),release=Promise.withResolvers();
  const {call,base}=await fixture(t,async(id,draftPreview,view,{deferValidation,continuationId,skipHandoff})=>{
    assert.equal(continuationId,undefined);
    assert.equal(skipHandoff,draftPreview?true:undefined);
    if(draftPreview) return {draftPreview:true,draftRoomId:view.roomId};
    assert.deepEqual(view,{});
    assert.equal(deferValidation,undefined);
    started.resolve();
    await release.promise;
    return {strictValidated:true};
  },undefined,{roomDrafts:true,shareUnrenderedPreviews:true,waitUntil:task=>tasks.push(task)});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const fast={workingCopyId,draftVersion,view:{roomId:'annex',backgroundValidation:true}};
  const draft=await call('preview_working_copy',fast);
  assert.equal(draft.draftRoomId,'annex');
  await started.promise;
  try {
    await call('edit_working_files',{workingCopyId,expectedDraftVersion:draftVersion,operationId:'edit',
      edits:[{op:'write',path:'design/vessel.mjs',text:'export const segments=42;'}]});
  } finally {release.resolve();}
  await Promise.all(tasks);
  assert.equal((await call('preview_working_copy',fast)).validation.status,'passed');
  const current=await call('get_working_copy',{workingCopyId});
  assert.equal(current.draftVersion,1);
  assert.equal(current.validation,undefined);
});

test('a retained house camera renders the requested room and angle without another compile',
  {skip:!process.env.TURNKEY_SOURCE_BROWSER},async t=>{
    const {startLocalSourcePreview}=await import('../server/authoring-local.mjs');
    const {decodeJpg}=await import('image-in-browser');
    const {store,sql,transaction,base,dir,git}=await fixture(t);
    // Optional six-megabyte benchmark. Alternate which path goes first so
    // neither path always pays for the first Chromium launch.
    const ornaments=process.env.TURNKEY_BENCHMARK_STILLS ? 48 : 0;
    for(const [name,x,front,back] of [['observatory',2,'red','blue'],['annex',7,'lime','yellow']]) {
      const path=join(dir,'rooms',name,'model');
      await mkdir(path,{recursive:true});
      await writeFile(join(path,'build.mjs'),`export function buildRoom({THREE}) {
        const panel=new THREE.Mesh(new THREE.BoxGeometry(2,2,.1),
          ['white','white','white','white','${front}','${back}'].map(color=>new THREE.MeshBasicMaterial({color})));
        panel.position.set(${x},1,-2);
        for(let i=0;i<${ornaments};i++) {
          const ornament=new THREE.Mesh(new THREE.SphereGeometry(.04,24,16),new THREE.MeshBasicMaterial({color:'white'}));
          ornament.position.set((i%2 ? .72 : -.72),-.9+Math.floor(i/2)*.078,.1);
          panel.add(ornament);
        }
        return panel;
      }`);
    }
    git(['add','rooms']);
    git(['-c','user.name=fixture','-c','user.email=fixture@example.test','commit','-m','Panels']);
    const repositoryPath=join(dir,'.git');
    const host=await startLocalSourcePreview({directory:dir,repositoryPath,projectId:'moss',roomDrafts:true});
    t.after(()=>host.close());
    const builds=[];
    const source=createSourceWorkingCopies({...host,store,sql,transaction,shareUnrenderedPreviews:true,roomDrafts:true,
      repository:{id:'panels',initialCommit:git(['rev-parse','HEAD'])},
      build(input){builds.push(input.view.roomId);return host.build(input);}});
    const ctx={actor:'owner'};
    const {workingCopyId,draftVersion}=await source.open({branch:'main',fromRevisionId:base,operationId:'panels'},ctx);
    const preview=view=>source.preview({workingCopyId,draftVersion,view},ctx);
    const house=await preview({});
    assert.equal(house.status,'ready',JSON.stringify(house.diagnostics));
    t.diagnostic('House output '+JSON.stringify(house.profile.geometry.output));
    for(const [roomId,orbitDeg,channel] of [['observatory',180,'b'],['annex',0,'g']]) {
      const camera={roomId,orbitDeg,includeStill:true};
      const start=performance.now();
      const first=await preview({...camera,reuseHouseScene:orbitDeg!==0});
      const middle=performance.now();
      const second=await preview({...camera,reuseHouseScene:orbitDeg===0});
      const end=performance.now();
      const [retained,partial]=orbitDeg ? [first,second] : [second,first];
      const [reusedMs,normalMs]=orbitDeg ? [middle-start,end-middle] : [end-middle,middle-start];
      t.diagnostic(roomId+' retained house '+Math.round(reusedMs)+' ms, room build + still '+Math.round(normalMs)+' ms');
      assert.equal(retained.status,'ready',JSON.stringify(retained.diagnostics));
      assert.equal(retained.outputId,house.outputId);
      assert.equal(partial.draftRoomId,roomId);
      assert.notEqual(partial.outputId,house.outputId);
      for(const result of [retained,partial]) {
        const pixel=decodeJpg({data:Buffer.from(result.still.data,'base64')}).getPixel(320,240);
        assert.ok(pixel[channel]>220 && pixel.r<30,roomId+' rendered '+[pixel.r,pixel.g,pixel.b]);
      }
    }
    assert.deepEqual(builds,[undefined,'observatory','annex']);
  });

test('house still reuse is opt-in, versioned and separate from partial room details and strict builds',async t=>{
  const events=[];
  t.mock.method(console,'info',entry=>{if(entry.event==='source_preview' && entry.includeStill) events.push(entry);});
  const builds=[],renders=[],tasks=[],runtimeDigest='f'.repeat(64),sceneFingerprint='a'.repeat(64);
  const {base,call}=await fixture(t,(_,draftPreview,view,{deferValidation})=>{
    builds.push({draftPreview,view,deferValidation});
    if(!draftPreview) return {strictValidated:true,runtimeDigest,sceneFingerprint};
    return {draftPreview:true,runtimeDigest,sceneFingerprint,...(view.roomId?{draftRoomId:view.roomId}:{}),
      diagnostics:[{message:view.roomId?'Reduced detail':'House only'}],
      ...(view.roomId?{outputId:'b'.repeat(64)}:{})};
  },runtimeDigest,{logSourcePerformance:true,shareUnrenderedPreviews:true,roomDrafts:true,draftDetail:{panel:{maxTextureSize:128}},
    waitUntil:task=>tasks.push(task),verifyRetainedPreview:async()=>true,
    async renderStill(request) {
      renders.push(request);
      return {...cameraJpeg,strictValidated:true,outputId:'untrusted',draftRoomId:'unknown'};
    }});
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const preview=(view,user,version=draftVersion)=>call('preview_working_copy',{workingCopyId,draftVersion:version,view},user);
  const fast={backgroundValidation:true};
  const camera={...fast,roomId:'observatory',includeStill:true,orbitDeg:-45,reuseHouseScene:true};
  const docs=await call('get_model_documentation',{topic:'source_authoring'});
  assert.match(docs.text,/view\.reuseHouseScene/);
  const {inputSchema}=await call('get_model_documentation',{topic:'tool/preview_working_copy'});
  assert.equal(inputSchema.properties.view.properties.reuseHouseScene.type,'boolean');
  await assert.rejects(preview({...camera,reuseHouseScene:'yes'}),/invalid_arguments/);
  await assert.rejects(preview({...camera,includeStill:false}),/invalid_view/);
  const house=await preview(fast);
  await Promise.all(tasks);
  assert.equal(builds.length,2);
  const [image,duplicate]=await Promise.all([preview(camera),preview(camera)]);
  assert.deepEqual(duplicate,image);
  assert.equal(events.length,2);
  assert.deepEqual(events.map(e=>[e.roomDraft,e.scene,e.still]).sort(),[[false,'cache','render'],[false,'join','join']]);
  assert.equal(image.outputId,house.outputId);
  assert.equal(image.viewerUrl,house.viewerUrl+'?scope=room%2Fobservatory&orbitDeg=-45');
  assert.equal(image.draftRoomId,undefined);
  assert.equal(image.strictValidated,undefined);
  assert.equal(image.draftPreview,true);
  assert.equal(image.validation.status,'passed');
  assert.deepEqual(image.diagnostics,house.diagnostics);
  assert.equal(image.profile.reusedBuildFrom,'preview');
  assert.deepEqual(renders,[{roomId:camera.roomId,orbitDeg:-45,cacheOwner:JSON.stringify([null,'owner']),outputId:house.outputId}]);
  await preview({...camera,orbitDeg:45});
  await preview({...camera,roomId:'annex'});
  await assert.rejects(preview(camera,'other'),/working_copy_not_found/);
  await assert.rejects(preview({...camera,roomId:'missing'}),/invalid_view/);
  await assert.rejects(preview({...camera,orbitDeg:365}),/invalid_view|invalid_arguments/);
  assert.equal(renders.length,3);
  assert.equal(builds.length,2);
  const partial=await preview({...camera,reuseHouseScene:false});
  assert.equal(partial.draftRoomId,camera.roomId);
  assert.notEqual(partial.outputId,house.outputId);
  assert.deepEqual(partial.diagnostics,[{message:'Reduced detail'}]);
  assert.equal(events.at(-1).roomDraft,true);
  assert.deepEqual(await preview(camera),image);
  assert.deepEqual([events.at(-1).roomDraft,events.at(-1).scene,events.at(-1).still],[false,'cache','cache']);
  assert.equal((await preview({...camera,backgroundValidation:false})).draftRoomId,camera.roomId);
  const next=await call('edit_working_files',{workingCopyId,expectedDraftVersion:0,operationId:'edit',
    edits:[{op:'replace',path:'design/vessel.mjs',oldText:'12',newText:'13'}]});
  assert.equal((await preview({...camera,backgroundValidation:false},'owner',next.draftVersion)).draftRoomId,camera.roomId);
  assert.equal(builds.length,5);
  assert.equal(tasks.length,1);
});

test('house camera retries transient errors, falls back for missing files and rejects unsuitable requests',async t=>{
  const {base,call,store,sql,transaction,repository}=await fixture(t);
  const {workingCopyId,draftVersion}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const houseId='a'.repeat(64),roomId='annex';
  let verify=true,mode='error',renders=0,builds=0;
  const host=(runtimeDigest='c'.repeat(64))=>createSourceWorkingCopies({
    store,sql,transaction,repository,runtimeDigest,shareUnrenderedPreviews:true,roomDrafts:true,
    async verifyRetainedPreview(){if(verify==='throws') throw Error('Offline');return verify;},
    async build({view}){
      builds++;
      return {status:'ready',draftPreview:true,runtimeDigest,...(view.roomId?{draftRoomId:view.roomId}:{}),sceneFingerprint:'e'.repeat(64),
        outputId:view.roomId?'b'.repeat(64):houseId,viewerUrl:'/example'};
    },
    async renderStill({outputId}){
      if(outputId===houseId) {
        renders++;
        if(mode==='error') throw Error('Capture error');
        if(mode==='missing') return null;
      }
      return cameraJpeg;
    }});
  const service=host();
  const preview=(view,source=service)=>source.preview({workingCopyId,draftVersion,view},{actor:'owner'});
  const camera={roomId,includeStill:true,reuseHouseScene:true};
  for(const view of [{...camera,includeStill:false},{...camera,roomId:undefined},{...camera,cleanBuild:true},
    {...camera,reuseHouseScene:'true'}]) await assert.rejects(preview(view),/requires a room still/);
  await preview({});
  assert.equal((await preview(camera)).status,'failed');
  mode='ok';
  assert.equal((await preview(camera)).outputId,houseId);
  assert.equal(builds,1);
  mode='missing';
  assert.equal((await preview({...camera,orbitDeg:5})).draftRoomId,roomId);
  mode='ok';
  assert.equal((await preview({...camera,orbitDeg:5})).outputId,houseId);
  assert.equal(renders,4);
  for(verify of [false,'throws']) assert.equal((await preview(camera)).draftRoomId,roomId);
  verify=true;
  assert.equal((await preview(camera,host('d'.repeat(64)))).draftRoomId,roomId);
  assert.equal(renders,4);
  assert.equal(builds,3);
});

test('a clean rebuild mismatch during house capture falls back to a partial draft',async t=>{
  const started=Promise.withResolvers(),resume=Promise.withResolvers();
  const runtimeDigest='c'.repeat(64);
  const host=await fixture(t,(_,draftPreview,view,{cleanBuild})=>({
    runtimeDigest,sceneFingerprint:'e'.repeat(64),outputId:(cleanBuild?'b':view.roomId?'c':'a').repeat(64),
    ...(view.roomId?{draftPreview:true,draftRoomId:view.roomId}:{strictValidated:true})
  }),runtimeDigest,{shareUnrenderedPreviews:true,roomDrafts:true,verifyRetainedPreview:async()=>true,
    renderStill:async({outputId})=>{
      if(outputId==='a'.repeat(64)) {started.resolve();await resume.promise;}
      return cameraJpeg;
    }});
  const copy=await host.call('open_working_copy',{branch:'main',fromRevisionId:host.base,operationId:'new'});
  const preview=view=>host.call('preview_working_copy',{workingCopyId:copy.workingCopyId,draftVersion:copy.draftVersion,view});
  await preview({});
  const still=preview({roomId:'annex',includeStill:true,reuseHouseScene:true});
  await started.promise;
  try {await assert.rejects(preview({cleanBuild:true}),/source_rebuild_mismatch/);}
  finally {resume.resolve();}
  assert.equal((await still).draftRoomId,'annex');
});

test('unrecognized furniture fields cannot disappear from new or pre-upgrade source drafts', async t=>{
  const {call,http,base,store,sql}=await fixture(t);
  const {workingCopyId}=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const mutation={workingCopyId,expectedDraftVersion:0,operationId:'change'};
  const design={...store.getRevision(base).state.design,lighting:'custom'};
  const response=await http('set_working_inputs',{...mutation,components:{design}});
  assert.equal(response.status,400);
  assert.equal((await response.json()).error.details.path,'/design/lighting');
  sql.exec("UPDATE source_versions SET document=json_set(document,'$.inputs.design',json(?)) WHERE draft=? AND version=0",JSON.stringify(design),workingCopyId);
  await assert.rejects(call('edit_working_model',{...mutation,edits:[
    {type:'add_wall',id:'south',roomIds:['observatory'],startMm:[0,0],endMm:[4000,0],heightMm:2500,thicknessMm:120}
  ]}),/invalid_design/);
  assert.equal((await call('get_working_copy',{workingCopyId})).draftVersion,0);
  assert.deepEqual((await call('read_working_input',{workingCopyId,draftVersion:0,component:'design'})).value,design);
});

test('a layout revision shares its Git commit while an independent builder edit shares the layout',async t=>{
  const {call,base,store,accept}=await fixture(t);
  const open=(fromRevisionId,operationId)=>call('open_working_copy',{branch:'main',fromRevisionId,operationId});
  const change=({workingCopyId,draftVersion},operationId)=>({workingCopyId,expectedDraftVersion:draftVersion,operationId});
  const asset={id:'bench',name:'Bench',widthMm:600,depthMm:300,heightMm:400,
    placementEnvelope:{support:'floor',minMm:[-300,-150,0],maxMm:[300,150,400]}};
  const instance={id:'bench-west',roomId:'observatory',assetRevision:'bench',xMm:900,yMm:900,zMm:0,yawDeg:0};
  const create=await call('edit_working_model',{...change(await open(base,'start'),'furnish'),edits:[
    {type:'add_catalog_asset',...asset},{type:'place_furniture',instance},
  ]});
  const placed=store.getRevision((await accept(create,'accept-layout')).revisionId);
  const move=await call('edit_working_model',{...change(await open(placed.id,'reopen'),'move'),
    edits:[{type:'move_furniture',id:instance.id,pose:{xMm:1300}}]});
  const moved=store.getRevision((await accept(move,'accept-move')).revisionId);
  assert.equal(placed.state.source.commit,moved.state.source.commit);
  assert.notEqual(placed.components.design,moved.components.design);
  assert.equal(placed.components.catalog,moved.components.catalog);
  assert.notEqual(placed.state.source.build.outputId,moved.state.source.build.outputId);
  const file=await call('edit_working_files',{...change(await open(moved.id,'open-source'),'change-source'),
    edits:[{op:'replace',path:'design/vessel.mjs',oldText:'12',newText:'13'}]});
  const rebuilt=store.getRevision((await accept(file,'accept-source')).revisionId);
  assert.notEqual(rebuilt.state.source.commit,moved.state.source.commit);
  assert.equal(rebuilt.components.design,moved.components.design);
  assert.equal(rebuilt.state.design.instances[0].xMm,1300);
  assert.equal(store.getRevision(placed.id).state.design.instances[0].xMm,900);
});

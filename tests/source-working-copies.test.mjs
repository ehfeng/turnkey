import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createProjectStore } from '../server/project-store.mjs';
import { createGitSourceRepository } from '../server/source-git-node.mjs';
import { createSourceWorkingCopies,guardSourcePublication } from '../server/source-working-copies.mjs';
import { createProjectService } from '../server/project-api.mjs';
import { handleProjectMcpRequest } from '../server/project-mcp.mjs';
import { reviewDesignChanges } from '../shared/revision-annotation.mjs';

async function fixture(t,buildExtras=()=>({}),runtimeDigest) {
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
    model:{schemaVersion:1,levels:[{id:'loft',name:'Loft',elevationMm:0}],rooms:[{id:'observatory',name:'Observatory',levelId:'loft',polygonMm:[[0,0],[4000,0],[0,4000]]}],walls:[],openings:[]},
    boards:{},viewer:{},design:{schemaVersion:1,geometryRevision:'fixture',instances:[]}
  }}).revisionId;
  source=createSourceWorkingCopies({store,sql,transaction,repository,runtimeDigest,async build({sourceCommit,state,workingCopyId,draftPreview}) {
    const bytes=await repository.read(sourceCommit,'design/vessel.mjs');
    if(bytes.toString().includes('broken')) return {status:'failed',diagnostics:['vessel syntax error']};
    const outputId=createHash('sha256').update(bytes).update(JSON.stringify(state)).digest('hex');
    return {status:'ready',outputId,viewerUrl:'/source-previews/'+outputId,roomFingerprints:{observatory:createHash('sha256').update(bytes).digest('hex')},...buildExtras(workingCopyId,draftPreview)};
  }});
  const service=createProjectService({store,authorize:(req)=>({actor:req.headers.get('x-user')}),sourceAuthoring:source});
  const call=async(name,input,user='owner')=>{
    const req=new Request('http://localhost/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','x-user':user},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{projectId:'moss',...input}}})});
    const {result,error}=await (await handleProjectMcpRequest(req,service)).json();
    if(error || result?.isError) throw Object.assign(new Error(JSON.stringify(error??result.structuredContent)),{details:result?.structuredContent?.error});
    return result.structuredContent;
  };
  async function accept(draft,operationId) {
    const {workingCopyId,draftVersion,baseRevisionId}=draft;
    const report=await call('review_working_copy',{workingCopyId,draftVersion});
    const input={workingCopyId,expectedDraftVersion:draftVersion,expectedHeadRevisionId:baseRevisionId,reportId:report.reportId,
      intent:'Review the vessel form',summaries:[...report.roomIds,...report.shared?[null]:[]].map(roomId=>({roomId,text:'Changed the reviewed design.'})),operationId};
    const receipt=await call('commit_working_copy',input);
    assert.deepEqual(await call('commit_working_copy',input),receipt);
    return receipt;
  }
  return {call,base,store,repository,accept,sql};
}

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

test('MCP edits an isolated exact Git tree, retains failed drafts, and requires the matching review for publication',async t=>{
  const {call,base,store,accept}=await fixture(t);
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
  await assert.rejects(call('commit_changes',{branch:'main',expectedHeadRevisionId:receipt.revisionId,operationId:'bad',state:tampered}),/source_build_required/);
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
  const alt=await change('alt','lamp.mjs','low');
  const a=await accept(one,'main-save'),b=await accept(alt,'alt-save');
  await assert.rejects(accept(differently,'stale'),/branch_conflict/);
  const next=await call('reconcile_working_copy',{workingCopyId:differently.workingCopyId,draftVersion:1,ontoRevisionId:a.revisionId,operationId:'reconcile'});
  assert.notEqual(next.workingCopyId,differently.workingCopyId);
  assert.deepEqual(next.changedPaths,['stair.mjs']);
  const plan=await call('prepare_merge',{sourceBranch:'alt',targetBranch:'main',expectedSourceHeadRevisionId:b.revisionId,expectedTargetHeadRevisionId:a.revisionId,operationId:'merge'});
  assert.deepEqual(plan.conflicts,[]);
  assert.equal(plan.validation.valid,true);
  assert.equal(plan.preview.status,'ready');
  const impact=reviewDesignChanges(store.getRevision(a.revisionId).state,plan.candidate);
  const accepted=await call('commit_merge',{planId:plan.id,operationId:'accept-merge',intent:'Accept both design changes',
    summaries:[...impact.roomIds,...impact.shared?[null]:[]].map(roomId=>({roomId,text:'Accepted merged source.'}))});
  assert.deepEqual(store.getRevision(accepted.revisionId).parentRevisionIds,[a.revisionId,b.revisionId]);
});

test('only operator-registered historical bindings can adopt a legacy revision',async t=>{
  const {call,base,store,repository,accept}=await fixture(t);
  const metadata={version:1,baselineCommit:repository.initialCommit,parts:[]};
  const forged=store.getRevision(base).state;
  forged.importProvenance={sourceBindings:metadata};
  await assert.rejects(call('commit_changes',{branch:'main',expectedHeadRevisionId:base,operationId:'forged-bindings',state:forged}),/source_build_required/);
  repository.bindingForRevision=id=>id===base?metadata:null;
  const draft=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'verified-bindings'});
  const accepted=await accept(draft,'adopt');
  const state=store.getRevision(accepted.revisionId).state;
  assert.deepEqual(state.importProvenance.sourceBindings,metadata);
  assert.equal(state.source.commit,metadata.baselineCommit);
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
  const {call,base,store,accept}=await fixture(t);
  const draft=await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open-edit-inputs'});
  const mutation={workingCopyId:draft.workingCopyId,expectedDraftVersion:0,operationId:'input1'};
  await assert.rejects(call('set_working_inputs',{...mutation,components:{source:{commit:'invalid'}}}));
  const catalog={assets:[{id:'seat',name:'Seat',placementEnvelope:{support:'floor',minMm:[-100,-100,0],maxMm:[100,100,400]}}]};
  const changed=await call('set_working_inputs',{...mutation,components:{catalog}});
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

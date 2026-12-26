import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createDesignRequests} from '../server/design-requests.mjs';
import {compileSourceScene} from 'turnkey/authoring-scene';
import {createProjectWorkflows} from 'turnkey/project-api';
import {createProjectStore} from '../server/project-store.mjs';
import {createSourceWorkingCopies,guardSourcePublication} from '../server/source-working-copies.mjs';
import {backupProject,restoreProject,verifyProjectBackup} from '../server/project-backup.mjs';
import {createNativePreviews,nativeRenderer} from '../server/project-native-preview.mjs';
import {modelFile} from '../hosted/worker-storage.mjs';
import {publicProjection} from '../hosted/worker-projection.mjs';

const actor='owner',projectId='estuary',branch='main';
const extensions={'studio.lights':{schemaVersion:3,dependsOn:[],data:{
  privateNote:'unpublished circuit id',rows:[{id:'same'},{id:'same'}],
}}};
const privateText=/studio\.lights|unpublished circuit id/;

function fixture(t,path=':memory:',seed=true) {
  const db=new DatabaseSync(path);
  t.after(()=>db.close());
  const {sql,transaction}=nodeDesignStorage(db);
  let source;
  const store=createProjectStore({projectId,sql,transaction,validateState:(...args)=>guardSourcePublication(source,...args)});
  if (seed) store.importHistory({operationId:'seed',actor,branches:[{name:branch,headRevisionId:'first'}],
    revisions:[{id:'first',actor,createdAt:'2026-01-01T00:00:00Z',parentRevisionIds:[],completeness:'complete',state:{
      model:{schemaVersion:1,levels:[{id:'ridge',name:'Ridge',elevationMm:0}],walls:[],openings:[],
        rooms:[{id:'pier',name:'Pier',levelId:'ridge',polygonMm:[[0,0],[4000,0],[0,4000]]}]},
      boards:{},viewer:{renderer:nativeRenderer},design:{schemaVersion:1,geometryRevision:'fixture',instances:[]},extensions,
    }}]});
  return {sql,transaction,store,authoring:options=>source=createSourceWorkingCopies({store,sql,transaction,...options})};
}

test('source drafts carry unknown extensions through review and save without exposing them to builders',async t=>{
  const {store,authoring}=fixture(t);
  const builds=[],probes=[],scopes=[],runtimeDigest='d'.repeat(64);
  const source=authoring({runtimeDigest,shareUnrenderedPreviews:true,verifyRetainedPreview:()=>true,
    previewInputScope:({state})=>{scopes.push(state);return [];},
    repository:{id:projectId,initialCommit:'a'.repeat(40),recordsIndependent(state){probes.push(state);return true;}},
    build({state,draftPreview}) {
      builds.push(state);
      return {status:'ready',outputId:'b'.repeat(64),viewerUrl:'/preview',draftPreview,runtimeDigest,sceneFingerprint:'c'.repeat(64)};
    }});
  const ctx={actor};
  const open=(fromRevisionId,operationId)=>source.open({branch,fromRevisionId,operationId},ctx);
  async function accept({workingCopyId,draftVersion,baseRevisionId},operationId) {
    const report=await source.review({workingCopyId,draftVersion},ctx);
    assert.doesNotMatch(JSON.stringify(report),privateText);
    const summaries=[...report.roomIds,...(report.shared?[null]:[])].map(roomId=>({roomId,text:'Reviewed pier.'}));
    const {revisionId}=await source.commit({workingCopyId,expectedDraftVersion:draftVersion,expectedHeadRevisionId:baseRevisionId,
      reportId:report.reportId,intent:'Improve pier survey',summaries,operationId},ctx);
    const saved=store.getRevision(revisionId);
    assert.equal(saved.components.extensions,store.getRevision('first').components.extensions);
    assert.deepEqual(saved.state.extensions,extensions);
    return saved;
  }
  const draft=await open('first','open');
  const {workingCopyId,draftVersion}=draft;
  assert.throws(()=>source.readInput({workingCopyId,draftVersion,component:'extensions'},ctx),{code:'invalid_working_inputs'});
  await assert.rejects(source.replaceInputs({workingCopyId,expectedDraftVersion:0,components:{extensions:{}},
    operationId:'replace'},ctx),{code:'invalid_working_inputs'});
  await source.preview({workingCopyId,draftVersion},ctx);
  const first=await accept(draft,'save');
  assert.ok(builds.length && scopes.length);
  const next=await open(first.id,'next');
  const record={id:'width',roomId:'pier',normalizedMm:300,classification:'measured'};
  const measured=await source.updateModel({workingCopyId:next.workingCopyId,expectedDraftVersion:0,
    edits:[{type:'add_measurement',record}],operationId:'measure'},ctx);
  const saved=await accept(measured,'reused');
  assert.deepEqual(saved.state.records.measurements,[record]);
  assert.ok(probes.length);
  for (const state of [...builds,...scopes,...probes]) {
    assert.equal(state.model.rooms[0].id,'pier');
    assert.ok(!Object.hasOwn(state,'extensions'));
  }
});

test('direct scene compilation gives the same builder inputs and outputs with or without private extensions',async t=>{
  const {store}=fixture(t);
  const {state}=store.getRevision('first');
  const {extensions:privateComponents,...core}=state;
  const builder=Buffer.from(`
    export function buildRoom({THREE,state,roomId}) {
      const group=new THREE.Group();
      group.name=state.extensions?.['studio.lights'].data.privateNote ?? state.model.rooms[0].id;
      return group;
    }`);
  const read=path=>path==='rooms/pier/model/build.mjs'?builder:null;
  const scene=await compileSourceScene({state,read});
  const mesh=scene.state.model.meshes.find(row=>row.roomId==='pier');
  assert.equal(JSON.parse(scene.blobs.get(mesh.assetRevision)).object.name,'pier');
  assert.deepEqual(scene,await compileSourceScene({state:core,read}));
  assert.deepEqual(state.extensions,extensions);
});

test('room update providers and preview hooks receive core inputs while proposals retain extensions',async t=>{
  const {sql,transaction,store}=fixture(t);
  const delivered=[];
  const workflows=createProjectWorkflows({store,sql,transaction,
    subscriptions:[{id:'runner',secret:'a'.repeat(32),url:'https://runner.example.test/hook',types:['room.model_update_requested']}],
    async send(request) {await workflows.receiveWebhook(request);return new Response();},
    provider:{submit({revision}) {delivered.push(revision);return {providerRequestId:'remote'};},verifyCompletion:()=>true},
    preparePreview({revision}) {delivered.push(revision);return {data:'preview',mimeType:'image/png'};},
  });
  const {jobId}=workflows.requestUpdate({actor,operationId:'request',branch,expectedHeadRevisionId:'first',
    roomId:'pier',instruction:'Measure the pier.'});
  assert.equal((await workflows.dispatch()).delivered,1);
  assert.equal((await workflows.runPending()).submitted,1);
  const record={id:'depth',roomId:'pier',normalizedMm:500,classification:'measured'};
  const result=await workflows.complete({jobId,providerRequestId:'remote',completionId:'done',
    edits:[{type:'add_measurement',record}]});
  assert.equal(result.status,'completed');
  assert.equal(delivered.length,2);
  for (const revision of delivered) {
    assert.equal(revision.state.model.rooms[0].id,'pier');
    assert.ok(!Object.hasOwn(revision.state,'extensions'));
    assert.ok(!Object.hasOwn(revision.components,'extensions'));
  }
  const saved=store.getRevision(result.proposal.revisionId);
  assert.deepEqual(saved.state.records.measurements,[record]);
  assert.deepEqual(saved.state.extensions,extensions);
});

test('native preview storage and both public and private viewer responses omit extension data',async t=>{
  const {store,sql}=fixture(t),files=new Map();
  const {state}=store.getRevision('first');
  const {extensions:privateComponents,...core}=state;
  assert.deepEqual(publicProjection(state),publicProjection(core));
  const bucket={put:(key,bytes)=>files.set(key,bytes),get:key=>new Response(files.get(key))};
  const previews=createNativePreviews({store,sql,bucket});
  await previews.build('first');
  const output=previews.output('first');
  assert.ok(output);
  for (const bytes of files.values()) assert.doesNotMatch(await new Response(bytes).text(),privateText);
  for (const isPublic of [true,false]) {
    const response=await modelFile(new Request('https://example.test/model/scene.json'),
      {PROJECT_ID:projectId,SOURCE_OUTPUTS:bucket},output,'scene.json',isPublic);
    assert.equal(response.status,200);
    const scene=await response.json();
    assert.equal(scene.model.rooms[0].id,'pier');
    assert.ok(!Object.hasOwn(scene,'extensions'));
  }
  assert.deepEqual(store.branchSnapshot({branch}).revision.state.extensions,extensions);
});

test('a public design fork sees no extensions and its accepted changes preserve the private original',async t=>{
  const {sql,transaction,store}=fixture(t);
  const {execute}=createDesignRequests({sql,transaction,store});
  const owner={actor:{id:actor},owner:true},visitor={actor:{id:'guest'},owner:false};
  async function call(name,args,context) {
    const result=await execute(name,{operationId:name,...args},context);
    assert.doesNotMatch(JSON.stringify(result),privateText);
    return result;
  }
  await call('publish_design',{expectedHeadRevisionId:'first'},owner);
  const {publicationId}=await call('get_public_design',{},{actor:null,owner:false});
  const {forkId,version}=await call('fork_design',{publicationId},visitor);
  const polygonMm=[[0,0],[4200,0],[0,4000]];
  const draft=await call('edit_design_fork',{forkId,expectedVersion:version,
    edits:[{type:'set_room_footprint',id:'pier',polygonMm}]},visitor);
  const request=await call('submit_design_request',{forkId,expectedVersion:draft.version,changeIds:['rooms:pier'],
    title:'Widen pier',description:'Allow for the new landing.'},visitor);
  const input={requestId:request.requestId,expectedRequestVersion:request.version};
  const {reviewId,headRevisionId}=await call('prepare_design_merge',input,owner);
  const accepted=await call('merge_design_request',{...input,reviewId,summary:'Accept the edited layout',expectedHeadRevisionId:headRevisionId},owner);
  const {state}=store.getRevision(accepted.mergedRevisionId);
  assert.deepEqual(state.model.rooms[0].polygonMm,polygonMm);
  assert.deepEqual(state.extensions,extensions);
});

test('SQLite backup and restore preserve opaque extensions and reject malformed envelopes',async t=>{
  const root=await mkdtemp(join(tmpdir(),'extension-backup-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const live=join(root,'live'),backup=join(root,'backup'),restored=join(root,'restored');
  await mkdir(join(live,'blobs'),{recursive:true});
  const {store,sql}=fixture(t,join(live,'project.sqlite'));
  sql.exec('CREATE TABLE project_retained_blobs(project,sha256,byte_length,mime_type)');
  // A rejected merge may exceed the aggregate limit even if each revision
  // fits. It must never make the project impossible to back up.
  const branches=['west','east'].map(name=>({name,headRevisionId:name}));
  const revisions=branches.map(({name:id})=>{
    const {state}=store.getRevision('first');
    for (let i=0;i<16;i++) state.extensions[id+'.light'+i]=extensions['studio.lights'];
    return {id,actor,createdAt:'2026-01-02T00:00:00Z',parentRevisionIds:['first'],completeness:'complete',state};
  });
  store.importHistory({operationId:'fork',actor,branches,revisions});
  const plan=store.prepareMerge({sourceBranch:'west',targetBranch:'east',expectedSourceHeadRevisionId:'west',
    expectedTargetHeadRevisionId:'east',operationId:'merge',actor});
  assert.equal(plan.validation.errors[0].code,'invalid_extension');
  const manifest=await backupProject(live,backup);
  assert.doesNotMatch(JSON.stringify(manifest),privateText);
  assert.deepEqual(await verifyProjectBackup(backup),manifest);
  assert.deepEqual(await restoreProject(backup,restored),manifest);
  const reopened=fixture(t,join(restored,'project.sqlite'),false).store;
  assert.deepEqual(reopened.getRevision('first'),store.getRevision('first'));
  assert.deepEqual(reopened.getRevision('first').state.extensions,extensions);
  assert.deepEqual(reopened.getMergePlan(plan.id).validation,plan.validation);
  const componentId=store.getRevision('first').components.extensions;
  for (const broken of [null,{'studio.lights':{schemaVersion:0,dependsOn:[],data:{}}}]) {
    sql.exec('UPDATE project_components SET content=? WHERE id=?',JSON.stringify(broken),componentId);
    assert.throws(()=>store.getRevision('first'),{code:'invalid_extension'});
    await assert.rejects(backupProject(live,join(root,'invalid')),{code:'invalid_extension'});
  }
});

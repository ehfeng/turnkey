import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BoxGeometry, Mesh } from 'three';
import { startLocalSourcePreview } from '../server/authoring-local.mjs';
import { createGitSourceRepository } from '../server/source-git-node.mjs';
import { sourcePreviewOutput } from '../server/authoring-output.mjs';
import { compileSourceScene, digest } from '../server/authoring-scene.mjs';
import { createProjectService } from '../server/project-api.mjs';
import { handleProjectMcpRequest } from '../server/project-mcp.mjs';
import { createProjectStore } from '../server/project-store.mjs';
import { verifiedInventory } from '../server/source-inventory.mjs';
import { createSourceWorkingCopies, guardSourcePublication } from '../server/source-working-copies.mjs';

const box = { support:'wall', minMm:[-50,0,0], maxMm:[50,100,100] };
const measurement = (id, value, evidence) => ({
  id, roomId:'refectory', objectId:'shelf', classification:'measured', original:{value,unit:'in'},
  normalizedMm:Math.round(value*254)/10, evidenceIds:[evidence],
});

async function fixture(t,{legacy=false,omitEntrypoints=false,host={}}={}) {
  const mesh = new Mesh(new BoxGeometry(0.1,0.1,0.1));
  mesh.position.set(0,0.05,-0.05);
  mesh.updateMatrix();
  const bytes = Buffer.from(JSON.stringify(mesh.toJSON()));
  const sha256 = digest(bytes);
  const assets = [1,2,3,4].map(n=>({
    id:'sconce-'+n, name:'Sconce '+n, sha256, widthMm:100, depthMm:100, heightMm:100, offsetMm:[0,50],
    placementEnvelope:{...box,solids:[
      {minMm:[-50,0,0],maxMm:[-25,100,100]}, {minMm:[25,0,0],maxMm:[50,100,100]},
    ]},
  }));
  const scene = {
    model:{schemaVersion:1,placementValidationVersion:1,levels:[{id:'entry',name:'Entry',elevationMm:0}],
      rooms:['galley','refectory'].map((id,i)=>({id,name:id,levelId:'entry',
        polygonMm:[[0,i*4000],[4000,i*4000],[4000,i*4000+3000],[0,i*4000+3000]]})),
      walls:[{id:'south',roomIds:['galley'],startMm:[0,0],endMm:[4000,0],heightMm:3000,thicknessMm:100}],openings:[]},
    catalog:{assets},
    design:{schemaVersion:1,geometryRevision:'survey',instances:assets.map(({id},i)=>({
      id:'fixture-'+i,assetRevision:id,roomId:'galley',xMm:500+i*1000,yMm:50,zMm:1600,yawDeg:0,
      wallMount:{wallId:'south',side:'left'},
    }))},
    records:{evidence:[{id:'survey',sourcePath:'survey.txt'}],
      measurements:[measurement('width',93,'survey'),measurement('height',100,'survey')]},
  };
  if (legacy) delete scene.model.placementValidationVersion;
  const retained = {read:()=>null,changedPathsSince:()=>[]};
  const repository = {id:'abbey',initialCommit:'c'.repeat(40),
    async merge(base,target,tip) {
      assert.equal(base,target);
      assert.equal(target,tip);
      return {commit:target};
    },
    async changes(){return [];},
  };
  const outputs = new Map(), builds = [], checks = [];
  async function retain(compiled,runtimeDigest) {
    const output = await sourcePreviewOutput(compiled);
    const {outputId,roomFingerprints,sharedFingerprint} = output;
    outputs.set(outputId,output);
    return {outputId,viewerUrl:'/source-previews/'+outputId+'/index.html',runtimeDigest,
      sceneFingerprint:output.manifest.files['scene.json'],roomFingerprints,sharedFingerprint};
  }
  // A retained release predating strict multi-solid verification accepted these gaps.
  const saved = await retain({state:scene,blobs:new Map([[sha256,bytes]]),
    roomFingerprints:{galley:digest(JSON.stringify(scene.design.instances.map(({id})=>[id,sha256]))),refectory:digest('[]')},
    sharedFingerprint:digest('[]')},digest('old runtime'));
  const state = {...scene,viewer:{},boards:{},
    importProvenance:{sourceBindings:{version:1,baselineCommit:repository.initialCommit,parts:[]}},
    source:{repositoryId:repository.id,commit:repository.initialCommit,entrypoints:[],build:saved}};
  if (omitEntrypoints) delete state.source.entrypoints;
  const runtimeDigest = digest('current runtime');
  const service = project(t,state,{repository,runtimeDigest,
    async verifyRetainedPreview({outputId,sceneFingerprint}) {
      checks.push(outputId);
      const {manifest,files} = outputs.get(outputId);
      const entries = await verifiedInventory(outputId,manifest.files);
      return manifest.files['scene.json']===sceneFingerprint && entries.every(([file,hash])=>digest(files.get(file))===hash);
    },
    async build({state,draftPreview}) {
      builds.push(state);
      try {
        const compiled = await compileSourceScene({state,draftPreview,...retained,
          readAsset:hash=>outputs.get(saved.outputId).files.get('blobs/'+hash)});
        return {status:'ready',...await retain(compiled,runtimeDigest),...(compiled.strictValidated ?
          {strictValidated:true} : {draftPreview:true,diagnostics:compiled.state.draftPlacementDiagnostics})};
      } catch (error) {
        return {status:'failed',diagnostics:[error.details??{message:error.message}]};
      }
    },
    ...host,
  });
  return {...service,builds,checks,outputs};
}

function project(t,state,host) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const sql = {exec:(query,...params)=>db.prepare(query).all(...params)};
  function transaction(fn) {
    db.exec('SAVEPOINT edit');
    try { return fn(); }
    catch (error) { db.exec('ROLLBACK TO edit'); throw error; }
    finally { db.exec('RELEASE edit'); }
  }
  let source;
  const store = createProjectStore({projectId:'abbey',sql,transaction,
    validateState:(s,parent,ctx)=>parent && guardSourcePublication(source,s,parent,ctx)});
  const {revisionId:base} = store.initializeProject({state,actor:'owner',operationId:'initialize'});
  source = createSourceWorkingCopies({store,sql,transaction,shareUnrenderedPreviews:true,...host});
  const service = createProjectService({store,sourceAuthoring:source,authorize:()=>({actor:'owner'})});
  async function call(name,args) {
    const request = new Request('http://localhost/mcp',{method:'POST',
      headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{projectId:store.projectId,...args}}})});
    const {result,error} = await (await handleProjectMcpRequest(request,service)).json();
    if (error || result.isError) throw Error(JSON.stringify(error??result.structuredContent));
    return result.structuredContent;
  }
  const open = (operationId,fromRevisionId=base)=>call('open_working_copy',{branch:'main',fromRevisionId,operationId});
  const edit = ({workingCopyId,draftVersion},operationId,edits)=>call('edit_working_model',{
    workingCopyId,expectedDraftVersion:draftVersion,operationId,edits});
  const review = ({workingCopyId,draftVersion})=>call('review_working_copy',{workingCopyId,draftVersion});
  async function commit({workingCopyId,draftVersion,baseRevisionId},report,operationId) {
    const input = {workingCopyId,expectedDraftVersion:draftVersion,expectedHeadRevisionId:baseRevisionId,reportId:report.reportId,
      operationId,intent:'Correct the survey',summaries:[...report.roomIds,...report.shared?[null]:[]].map(roomId=>({
        roomId,text:'Correct the recorded dimensions.'}))};
    const receipt = await call('commit_working_copy',input);
    assert.deepEqual(await call('commit_working_copy',input),receipt);
    return store.getRevision(receipt.revisionId);
  }
  return {open,edit,review,commit,call,store,base,state,source};
}

test('MCP accepts measured shelf corrections against the retained scene despite unrelated sconce errors',async t=>{
  const {open,edit,review,commit,call,builds,checks,store,base,state} = await fixture(t);
  const edits = [
    {type:'add_evidence',record:{id:'tape',sourcePath:'remeasurement.txt'}},
    {type:'add_measurement',supersedesId:'width',record:measurement('width-2',94,'tape')},
    {type:'add_measurement',supersedesId:'height',record:measurement('height-2',96,'tape')},
  ];
  const stale = await edit(await open('concurrent'),'alternate',edits);
  const otherReport = await review(stale);
  const draft = await edit(await open('open'),'measure',edits);
  await assert.rejects(edit({...draft,draftVersion:0},'outdated',edits),/draft_conflict/);
  const report = await review(draft);
  assert.deepEqual(report.diagnostics,[]);
  assert.deepEqual(report.roomIds,['refectory']);
  assert.equal(report.outputId,state.source.build.outputId);
  assert.equal(report.reusedGeometry,true);
  const revision = await commit(draft,report,'save');
  assert.deepEqual(revision.parentRevisionIds,[base]);
  assert.deepEqual(store.getRevision(base).state,state);
  assert.deepEqual(revision.state.source,state.source);
  assert.deepEqual(revision.state.records,{
    evidence:[...state.records.evidence,edits[0].record],
    measurements:[
      {...state.records.measurements[0],supersededById:'width-2'},
      {...state.records.measurements[1],supersededById:'height-2'},
      {...edits[1].record,supersedesId:'width'}, {...edits[2].record,supersedesId:'height'},
    ],
  });
  await assert.rejects(commit(stale,otherReport,'stale'),/branch_conflict/);
  assert.equal(store.listBranches()[0].headRevisionId,revision.id);
  assert.ok(checks.includes(state.source.build.outputId));
  assert.equal(builds.length,0);
  const reverted=await call('revert_revision',{revisionId:base,branch:'main',expectedHeadRevisionId:revision.id,
    operationId:'undo',intent:'Restore survey',summaries:[{roomId:'refectory',text:'Restore the prior readings.'},{roomId:null,text:'Restore survey evidence.'}]});
  assert.deepEqual(store.getRevision(reverted.revisionId).state,state);
  assert.equal(builds.length,0);
});

for (const [field,options] of [['validation version',{legacy:true}],['entrypoints',{omitEntrypoints:true}]]) {
  test('a correction preserves a legacy revision with no '+field+' field',async t=>{
    const {open,edit,review,commit,builds,state}=await fixture(t,options);
    const draft=await edit(await open('open'),'record',[
      {type:'add_measurement',supersedesId:'width',record:measurement('corrected',94,'survey')},
    ]);
    const saved=await commit(draft,await review(draft),'save');
    assert.deepEqual(saved.state.model,state.model);
    assert.deepEqual(saved.state.source,state.source);
    assert.equal(builds.length,0);
  });
}

test('reconciling independent legacy corrections preserves both readings without upgrading geometry',async t=>{
  const {open,edit,review,commit,call,builds,state}=await fixture(t,{legacy:true});
  const width=await edit(await open('first'),'width',[
    {type:'add_measurement',supersedesId:'width',record:measurement('width-2',94,'survey')},
  ]);
  const height=await edit(await open('second'),'height',[
    {type:'add_measurement',supersedesId:'height',record:measurement('height-2',96,'survey')},
  ]);
  const first=await commit(width,await review(width),'publish-width');
  const reconciled=await call('reconcile_working_copy',{workingCopyId:height.workingCopyId,draftVersion:height.draftVersion,
    ontoRevisionId:first.id,operationId:'reconcile'});
  const saved=await commit(reconciled,await review(reconciled),'publish-height');
  assert.deepEqual(saved.parentRevisionIds,[first.id]);
  assert.deepEqual(saved.state.source,state.source);
  assert.deepEqual(saved.state.model,state.model);
  assert.deepEqual(Object.fromEntries(saved.state.records.measurements.filter(m=>m.supersedesId)
    .map(m=>[m.supersedesId,m.original.value])),{width:94,height:96});
  assert.equal(builds.length,0);
});

test('a divergent clean preview finishing during retained verification blocks the in-flight commit',async t=>{
  const checking=Promise.withResolvers(),resume=Promise.withResolvers();
  let pause=false;
  const {open,edit,review,commit,call,store,base}=await fixture(t,{host:{
    async verifyRetainedPreview() {
      if (pause) {
        checking.resolve();
        await resume.promise;
      }
      return true;
    },
    async retainedSceneWithRecords(){return digest('expected scene with updated records');},
    async build() {
      return {status:'ready',strictValidated:true,runtimeDigest:digest('current runtime'),viewerUrl:'/different',
        outputId:digest('different output'),sceneFingerprint:digest('changed mesh')};
    },
  }});
  const draft=await edit(await open('open'),'record',[
    {type:'add_measurement',supersedesId:'width',record:measurement('corrected',94,'survey')},
  ]);
  const report=await review(draft);
  assert.equal(report.reusedGeometry,true);
  pause=true;
  const pending=commit(draft,report,'save');
  await Promise.race([checking.promise,pending.then(()=>assert.fail('A commit must verify the retained preview again.'))]);
  try {
    const clean=await call('preview_working_copy',{workingCopyId:draft.workingCopyId,draftVersion:draft.draftVersion,
      view:{cleanBuild:true}});
    assert.equal(clean.sceneFingerprint,digest('changed mesh'));
  } finally {resume.resolve();}
  await assert.rejects(pending,/source_rebuild_mismatch|stale_review/);
  assert.equal(store.listBranches()[0].headRevisionId,base);
});

test('record-only edits still reject missing evidence and forged correction links',async t=>{
  const {open,edit,review,source,state,store,base,builds}=await fixture(t);
  const draft=await open('open');
  await assert.rejects(edit(draft,'missing',[
    {type:'add_measurement',record:measurement('second',94,'lost')},
  ]),/missing_reference/);
  const records=structuredClone(state.records);
  records.measurements[0].supersededById='height';
  const raw=await source.replaceInputs({workingCopyId:draft.workingCopyId,expectedDraftVersion:0,
    operationId:'broken-link',components:{records}},{actor:'owner'});
  await assert.rejects(review(raw),/incompatible_supersession/);
  assert.equal(store.listBranches()[0].headRevisionId,base);
  assert.equal(builds.length,0);
});

test('a retained mesh lost after review prevents reuse on commit',async t=>{
  const {open,edit,review,commit,store,outputs,state,base,builds} = await fixture(t);
  const draft = await edit(await open('open'),'measure',[
    {type:'add_measurement',supersedesId:'width',record:measurement('corrected',94,'survey')},
  ]);
  const report = await review(draft);
  assert.equal(report.reusedGeometry,true);
  outputs.get(state.source.build.outputId).files.delete('blobs/'+state.catalog.assets[0].sha256);
  await assert.rejects(commit(draft,report,'publish'),/Missing or damaged retained geometry/);
  assert.equal(builds.length,1);
  assert.equal(store.listBranches()[0].headRevisionId,base);
});

test('MCP repairs four invalid sconce envelopes with strict preview and unchanged mesh bytes and poses',async t=>{
  const {open,edit,review,commit,call,outputs,state} = await fixture(t);
  const initial = await open('open');
  const preview = ({workingCopyId,draftVersion})=>call('preview_working_copy',{workingCopyId,draftVersion});
  const broken = await preview(initial);
  assert.deepEqual(broken.diagnostics.map(row=>[row.kind,row.assetRevision]),
    state.catalog.assets.map(({id})=>['unverified_placement_solids',id]));
  const edits = state.catalog.assets.map(({id})=>({type:'update_catalog_asset',id,placementEnvelope:box}));
  const partial = await edit(initial,'first',[
    edits[0],{type:'add_measurement',supersedesId:'height',record:measurement('corrected',96,'survey')},
  ]);
  await assert.rejects(review(partial),/unverified_placement_solids/);
  const repaired = await edit(await open('repair'),'all-four',edits);
  const ready = await preview(repaired);
  assert.equal(ready.status,'ready');
  assert.deepEqual(ready.diagnostics??[],[]);
  const report = await review(repaired);
  assert.deepEqual(report.diagnostics,[]);
  assert.equal(report.outputId,ready.outputId);
  assert.notEqual(report.outputId,state.source.build.outputId);
  const revision = await commit(repaired,report,'save');
  assert.deepEqual(revision.state.catalog.assets,state.catalog.assets.map(asset=>({...asset,placementEnvelope:box})));
  assert.deepEqual(revision.state.design,state.design);
  assert.deepEqual(revision.state.model,state.model);
  assert.deepEqual(revision.state.source.build.roomFingerprints,state.source.build.roomFingerprints);
  const before = outputs.get(state.source.build.outputId), after = outputs.get(report.outputId);
  const meshPath = 'blobs/'+state.catalog.assets[0].sha256;
  assert.deepEqual(after.files.get(meshPath),before.files.get(meshPath));
  assert.deepEqual(JSON.parse(after.files.get('scene.json')).design,state.design);
});

for (const consumes of [false,true]) {
  test('local source preview '+(consumes?'rebuilds a measured shelf':'reuses geometry independent of measurements'),async t=>{
    const directory = await mkdtemp(join(tmpdir(),'turnkey-shelf-'));
    t.after(()=>rm(directory,{recursive:true,force:true}));
    const git = (...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',
      '-c','user.name=Fixture','-c','user.email=fixture@example.test',...args],{cwd:directory,encoding:'utf8'}).trim();
    git('init','-qb','main');
    const room = join(directory,'rooms','refectory','model');
    await mkdir(room,{recursive:true});
    await writeFile(join(room,'build.mjs'),`export function buildRoom({THREE${consumes?',state':''}}) {
      const width = ${consumes?'state.records.measurements.find(m => !m.supersededById).normalizedMm':'2362.2'};
      const shelf = new THREE.Mesh(new THREE.BoxGeometry(width/1000,0.1,0.4));
      shelf.position.set(2,0.05,-1);
      shelf.userData.turnkeyPlacement = {id:'shelf',support:'floor'};
      return shelf;
    }`);
    git('add','rooms');
    git('commit','-qm','Shelf');
    const repositoryPath = join(directory,'.git');
    const repository = createGitSourceRepository({directory:repositoryPath,id:'abbey',initialCommit:git('rev-parse','HEAD')});
    const host = await startLocalSourcePreview({directory,repositoryPath,projectId:'abbey'});
    t.after(()=>host.close());
    const state = {
      viewer:{},boards:{},design:{schemaVersion:1,geometryRevision:'shelf',instances:[]},
      model:{schemaVersion:1,levels:[{id:'hall',name:'Hall',elevationMm:0}],walls:[],openings:[],
        rooms:[{id:'refectory',name:'Refectory',levelId:'hall',polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}]},
      records:{evidence:[{id:'survey',sourcePath:'survey.txt'}],measurements:[measurement('width',93,'survey')]},
    };
    const builds = t.mock.fn(host.build);
    const {open,review,edit,commit,call,store} = project(t,state,{repository,...host,build:builds});
    const first = await open('first');
    const baseline = await commit(first,await review(first),'publish');
    const original = baseline.state.source.build;
    const next = await edit(await open('second',baseline.id),'measure',[
      {type:'add_measurement',supersedesId:'width',record:measurement('corrected',94,'survey')},
    ]);
    const ready = await call('preview_working_copy',{workingCopyId:next.workingCopyId,draftVersion:next.draftVersion});
    assert.equal(ready.status,'ready',JSON.stringify(ready.diagnostics));
    const report = await review(next);
    assert.equal(report.outputId,ready.outputId);
    assert.deepEqual(report.diagnostics,[]);
    const updated = await commit(next,report,'accept');
    const current = updated.state.source.build;
    assert.equal(current.outputId,ready.outputId);
    assert.equal(builds.mock.callCount(),consumes ? 2 : 1);
    if (consumes) {
      assert.notEqual(current.outputId,original.outputId);
      assert.notEqual(current.roomFingerprints.refectory,original.roomFingerprints.refectory);
      const tooWide = await edit(await open('third',updated.id),'recheck',[
        {type:'add_measurement',supersedesId:'corrected',record:measurement('oversize',194,'survey')},
      ]);
      await assert.rejects(review(tooWide),/placement_bounds/);
      assert.equal(store.listBranches()[0].headRevisionId,updated.id);
    } else {
      assert.deepEqual(current,original);
      const clean=await call('review_working_copy',{workingCopyId:next.workingCopyId,draftVersion:next.draftVersion,cleanBuild:true});
      assert.notEqual(clean.reportId,report.reportId);
      assert.notEqual(clean.outputId,report.outputId);
      assert.deepEqual((await review(next)).reportId,clean.reportId);
    }
  });
}

test('strict review rejects a visible material change from an envelope edit, even with records or legacy defaults',async t=>{
  const bounds = {minMm:[-50,-50,0],maxMm:[50,50,100]};
  const envelope = {support:'floor',...bounds};
  const state = {
    viewer:{},boards:{},model:{schemaVersion:1,levels:[{id:'annex',name:'Annex',elevationMm:0}],
      rooms:[{id:'atelier',name:'Atelier',levelId:'annex',polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}],
      walls:[],openings:[]},
    catalog:{assets:[{id:'lamp',placementEnvelope:{...envelope,solids:[bounds]}}]},
    design:{schemaVersion:1,geometryRevision:'initial',instances:[
      {id:'light',roomId:'atelier',assetRevision:'lamp',xMm:1200,yMm:500,zMm:0,yawDeg:0},
    ]},
  };
  const files = {
    'turnkey.source.json':JSON.stringify({assets:{lamp:'lamp.mjs'}}),
    'lamp.mjs':`export function buildAsset({THREE,state}) {
      const color=state.catalog.assets[0].placementEnvelope.solids ? 0xff0000 : 0x0000ff;
      const lamp=new THREE.Mesh(new THREE.BoxGeometry(0.1,0.1,0.1),new THREE.MeshBasicMaterial({color}));
      lamp.position.y=0.05;
      return lamp;
    }`,
  };
  const host = {
    repository:{id:'abbey',initialCommit:'a'.repeat(40)},
    async build({state}) {
      const result = await compileSourceScene({state,read:path=>files[path]?Buffer.from(files[path]):null});
      const {outputId,roomFingerprints,sharedFingerprint} = await sourcePreviewOutput(result);
      return {status:'ready',outputId,viewerUrl:'/preview/'+outputId,roomFingerprints,sharedFingerprint};
    },
  };
  const {open,edit,review,commit,store} = project(t,state,host);
  const initial = await open('first');
  const baseline = await commit(initial,await review(initial),'publish');
  const adjusted = await edit(await open('adjust',baseline.id),'adjust-bounds',[
    {type:'update_catalog_asset',id:'lamp',placementEnvelope:{...envelope,minMm:[-50.1,-50,0],solids:[bounds]}},
  ]);
  assert.deepEqual((await review(adjusted)).diagnostics,[]);
  const enclose = {type:'update_catalog_asset',id:'lamp',placementEnvelope:envelope};
  const changed = await edit(await open('second',baseline.id),'enclose',[enclose]);
  await assert.rejects(review(changed),/catalog_render_changed/);
  const measured = await edit(changed,'measure',[
    {type:'add_measurement',record:{id:'sill',roomId:'atelier',classification:'measured',normalizedMm:950}},
  ]);
  await assert.rejects(review(measured),/catalog_render_changed/);
  assert.equal(store.listBranches()[0].headRevisionId,baseline.id);
  const historical = structuredClone(baseline.state);
  delete historical.model.placementValidationVersion;
  delete historical.source.entrypoints;
  const legacy = project(t,historical,host);
  const corrected = await legacy.edit(await legacy.open('historical'),'enclose',[enclose]);
  await assert.rejects(legacy.review(corrected),/catalog_render_changed/);
  const mixed = await edit(measured,'move',[{type:'move_furniture',id:'light',pose:{xMm:1500}}]);
  assert.deepEqual((await review(mixed)).diagnostics,[]);
});

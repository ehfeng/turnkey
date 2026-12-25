import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createLayoutEditor,layoutReply} from '../server/project-review-layout.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const stool={id:'seat',roomId:'alcove',assetRevision:'stool',xMm:1200,yMm:1000,zMm:0,yawDeg:0};
const run=(runtime,subject,action,input,options)=>layoutReply(()=>
  createLayoutEditor({...runtime,...options})(action,input,{actor:{id:subject}}));
const move=xMm=>({type:'move_furniture',id:stool.id,pose:{xMm}});
function fixture(t,mainOwner) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const storage=nodeDesignStorage(db);
  const store=createProjectStore({...storage,projectId:'willow',mainOwner});
  const {state}=setupArguments('plan',{roomId:'alcove',levelId:'attic'});
  state.design.instances=[stool];
  state.catalog={schemaVersion:1,assets:[{id:'stool',name:'Stool',widthMm:300,depthMm:300,heightMm:450,notes:'private'}]};
  state.viewer={renderer:'turnkey-native'};
  state.boards={};
  const {revisionId}=store.initializeProject({state,actor:{id:'owner'},operationId:'start'});
  const options={native:true,transaction:storage.transaction};
  const input={revisionId,branch:'main',alternative:'',operationId:crypto.randomUUID(),edits:[move(1500)],imports:[]};
  const save=(changes={},subject='owner')=>run({store},subject,'save',{...input,...changes},options);
  return {store,revisionId,options,input,save};
}

test('browser layout editing requires an enabled native home and a permitted branch', async t=>{
  const {store,revisionId,options,input,save}=fixture(t,'owner');
  const catalog=await run({store},'owner','catalog',{revisionId},options);
  assert.equal(catalog.status,200);
  assert.equal(catalog.value.catalog.assets[0].notes,undefined);
  assert.equal(catalog.value.catalog.assets[0].name,'Stool');
  assert.deepEqual(catalog.value.design.instances,[stool]);
  assert.equal((await run({store},'owner','save',input)).status,503);
  assert.equal((await run({store},'owner','review',input,options)).status,404);
  assert.equal((await save({},'other')).status,403);
  for(const changes of [{imports:[{}]}, {actor:{id:'owner'}}, {edits:[{type:'remove_wall',id:'alcove-wall-0'}]},
    {edits:[{...move(1800),extra:true}]}, {edits:[]}, {operationId:'invalid'}])
    assert.equal((await save(changes)).status,400);
  assert.deepEqual(store.listBranches(),[{name:'main',headRevisionId:revisionId}]);
  for(const state of [{viewer:{}}, {viewer:{renderer:'turnkey-native'},source:{build:{outputId:'build'}}}]) {
    const runtime={store:{getRevision:()=>({state}),allowsBranchWrite:()=>true},sourceAuthoring:{}};
    for(const action of ['catalog','save'])
      assert.equal((await run(runtime,'owner',action,input,options)).status,409);
    if(state.source)assert.equal((await run(runtime,'owner','catalog',input)).status,200);
  }
});

test('direct layout saves use the exact head and replay only the original editor and edits', async t=>{
  const {store,revisionId,save}=fixture(t);
  const first=await save();
  assert.equal(first.status,200);
  assert.equal(first.value.branch,'main');
  const updated=store.getRevision(first.value.revisionId);
  assert.deepEqual(updated.parentRevisionIds,[revisionId]);
  assert.equal(updated.state.design.instances[0].xMm,1500);
  assert.equal((await save({},'other')).status,409);
  assert.equal((await save({edits:[move(1700)]})).status,409);
  const place={type:'place_furniture',instance:{...stool,id:'extra',xMm:2500}};
  const next={operationId:crypto.randomUUID(),edits:[place,{type:'remove_furniture',id:stool.id}]};
  assert.equal((await save(next)).status,409);
  const second=await save({...next,revisionId:updated.id});
  assert.equal(second.status,200);
  assert.deepEqual(store.getRevision(second.value.revisionId).state.design.instances,[place.instance]);
  assert.deepEqual(await save(),first);
  assert.deepEqual(store.listBranches(),[{name:'main',headRevisionId:second.value.revisionId}]);
});

test('alternative saves are atomic, reject unrelated history and never overwrite a branch', async t=>{
  const {store,revisionId,save}=fixture(t);
  const main=await save();
  const alternate={operationId:crypto.randomUUID(),alternative:'Window seat',edits:[move(2500)]};
  assert.equal((await save({...alternate,edits:[move(50000)]})).status,400);
  assert.deepEqual(store.listBranches(),[{name:'main',headRevisionId:main.value.revisionId}]);
  const saved=await save(alternate);
  assert.equal(saved.status,200);
  assert.equal(saved.value.branch,alternate.alternative);
  assert.deepEqual(store.getRevision(saved.value.revisionId).parentRevisionIds,[revisionId]);
  assert.deepEqual(await save(alternate),saved);
  assert.equal((await save({...alternate,operationId:crypto.randomUUID()})).status,409);
  assert.equal((await save({operationId:crypto.randomUUID(),revisionId:saved.value.revisionId,alternative:'Desk'})).status,409);
  assert.equal(store.listBranches().length,2);
  assert.equal(store.branchSnapshot({branch:'main'}).revisionId,main.value.revisionId);
});

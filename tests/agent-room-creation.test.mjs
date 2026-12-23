import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import * as THREE from 'three';
import {createHouseModelScene} from '../lib/house-model.mjs';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {createSourceWorkingCopies} from '../server/source-working-copies.mjs';
import {applyModelOperations,createImmutableModelState,applyImmutableModelOperations} from '../shared/project-model.mjs';
import {editDesign,publicDesign} from '../shared/design-changes.mjs';
import {connectRpc,homeApp} from './fixtures/home-app.mjs';
import {pngBase64,setupArguments} from './fixtures/native-home.mjs';

const room={type:'add_room',id:'library',name:'Library',levelId:'terrace',originMm:[4000,0],
  polygonMm:[[4000,0],[6000,0],[6000,3000],[4000,3000]]};
const asset={type:'add_catalog_asset',id:'reader',name:'Reading chair',widthMm:600,depthMm:720,heightMm:880};
const place={type:'place_furniture',instance:{id:'chair',roomId:room.id,assetRevision:asset.id,xMm:800,yMm:1000,zMm:0,yawDeg:90}};
const setup=id=>setupArguments(id,{roomId:'orchid',levelId:room.levelId});

test('a returning agent adds a measured room, asset and placement in one revision',async t=>{
  const {login,request,directory,settle}=homeApp(t);
  const first=await login('tess');
  await directory.changeHome('tess','create',{name:'Hill House',slug:'hill',requestId:'first'});
  async function connect(cookie) {
    const rpc=await connectRpc(request,cookie);
    const call=async(name,args={})=>{
      const {result}=await (await rpc('tools/call',{name,arguments:args})).json();
      assert.equal(result.isError,false,JSON.stringify(result.structuredContent?.error));
      return result.structuredContent;
    };
    const [{projectId,url}]=(await call('list_homes')).homes;
    return {url,call:(name,args)=>call(name,{projectId,...args})};
  }
  const firstAgent=await connect(first);
  const upload=await firstAgent.call('upload_project_image',{imageBase64:pngBase64});
  const initial=await firstAgent.call('initialize_project',setup(upload.id));
  await settle();
  const cookie=await login('tess');
  const {call,url}=await connect(cookie);
  const {branches:[{name:branch,headRevisionId:baseRevisionId}]}=await call('list_branches');
  assert.equal(baseRevisionId,initial.revisionId);
  const args={branch,baseRevisionId,operationId:'furnish-library',edits:[room,asset,place]};
  const saved=await call('apply_project_edits',args);
  assert.deepEqual(await call('apply_project_edits',args),saved);
  assert.deepEqual(new Set(saved.affectedObjectIds),new Set([room.id,asset.id,place.instance.id]));
  const {revisionId}=saved;
  const before=await call('get_project_revision',{revisionId:baseRevisionId});
  const after=await call('get_project_revision',{revisionId});
  assert.deepEqual(after.parentRevisionIds,[baseRevisionId]);
  assert.deepEqual(after.state.boards,before.state.boards);
  assert.deepEqual(after.state.model.walls,before.state.model.walls);
  assert.deepEqual(after.state.model.rooms.slice(0,1),before.state.model.rooms);
  assert.deepEqual((await call('get_room_context',{revisionId,roomId:room.id})).furniture,[place.instance]);

  await settle();
  const visit=path=>request(path,{headers:{Cookie:cookie}});
  const page=await visit(url+'?revision='+revisionId);
  assert.equal(page.headers.get('X-Turnkey-Model'),'ready');
  const output=(await page.text()).match(/data-output="([^"]+)"/)[1];
  const state=await (await visit(output+'scene.json')).json();
  const scene=createHouseModelScene({THREE});
  t.after(()=>scene.dispose());
  const root=scene.update(state.model,state);
  assert.ok(root.getObjectByName('room:library'));
  assert.deepEqual(root.userData.unavailableAssetIds,[]);
  const item=root.getObjectByName('furniture:chair');
  const bounds=new THREE.Box3().setFromObject(item);
  assert.ok(bounds.getSize(new THREE.Vector3()).distanceTo(new THREE.Vector3(.72,.88,.6))<1e-6);
  assert.ok(bounds.getCenter(new THREE.Vector3()).distanceTo(new THREE.Vector3(4.8,.44,-1))<1e-6);
  let disposed=false;
  item.children[0].geometry.addEventListener('dispose',()=>disposed=true);
  // Existing assets with a missing retained file still report the problem.
  state.catalog.assets[0].sha256='f'.repeat(64);
  scene.update(state.model,state);
  assert.equal(disposed,true);
  assert.deepEqual(root.userData.unavailableAssetIds,[state.catalog.assets[0].id]);
});

test('room and catalog creation protect existing records and require measured dimensions',()=>{
  const state=setup('plan').state;
  const original=createImmutableModelState({...state,catalog:{assets:[]}});
  const added=applyImmutableModelOperations(original,[room,asset,place]);
  assert.equal(original.model.rooms.length,1);
  assert.deepEqual(original.catalog.assets,[]);
  assert.throws(()=>applyModelOperations(added,[room]),/already exists/);
  assert.throws(()=>applyModelOperations(added,[asset]),/already exists/);
  assert.throws(()=>applyModelOperations(state,[{...room,levelId:'missing'}]),/Unknown levels/);
  assert.throws(()=>applyModelOperations(state,[{...room,polygonMm:null}]),/polygon/);
  assert.throws(()=>applyModelOperations(state,[{...room,polygonMm:[[0,0],[0,3],[0,5]]}]),/area/);
  assert.throws(()=>applyModelOperations(state,[{...asset,heightMm:0}]),/positive/);
  assert.throws(()=>applyModelOperations(state,[{...asset,sha256:'f'.repeat(64)}]),/Unsupported field/);
  const placementEnvelope={support:'floor',minMm:[-300,0,0],maxMm:[300,720,880]};
  assert.deepEqual(applyModelOperations(state,[{...asset,placementEnvelope}]).catalog.assets[0].placementEnvelope,placementEnvelope);
  assert.throws(()=>applyModelOperations(state,[{...asset,widthMm:10,placementEnvelope}]),/matching/);
  assert.throws(()=>applyModelOperations(state,[room,asset,{...place,instance:{...place.instance,xMm:0}}]),/outside/);
  for (const edit of [room,asset]) assert.throws(()=>editDesign(publicDesign(state),[edit]),e=>e.code==='unsupported_edit');
});

test('working model edits retain new catalog entries privately alongside rooms and placements',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const storage=nodeDesignStorage(db);
  const store=createProjectStore({projectId:'moss',...storage});
  const {revisionId}=store.initializeProject({branch:'main',actor:'tess',operationId:'survey',
    state:{...setup('plan').state,viewer:{},boards:{}}});
  const source=createSourceWorkingCopies({store,...storage,repository:{id:'moss',initialCommit:'f'.repeat(40)},build:assert.fail});
  const ctx={actor:'tess'};
  const {workingCopyId}=await source.open({branch:'main',fromRevisionId:revisionId,operationId:'open'},ctx);
  const input={workingCopyId,expectedDraftVersion:0,operationId:'draft',edits:[room,asset,place]};
  const draft=await source.updateModel(input,ctx);
  assert.deepEqual(await source.updateModel(input,ctx),draft);
  const read=(component,group,id)=>source.readInput({workingCopyId,draftVersion:draft.draftVersion,component,group,id},ctx).value;
  assert.equal(read('model','rooms',room.id).name,room.name);
  assert.deepEqual(read('design','instances',place.instance.id),place.instance);
  const item=read('catalog','assets',asset.id);
  assert.deepEqual(item.placementEnvelope,{support:'floor',minMm:[-300,-360,0],maxMm:[300,360,880]});
  assert.equal(item.format,undefined);
  assert.equal(store.getRevision(revisionId).state.catalog,undefined);
  assert.equal(store.listBranches()[0].headRevisionId,revisionId);
});

test('typed catalog corrections reject unrelated fields, invalid solids and measured mesh changes',()=>{
  const state=applyModelOperations({...setup('plan').state,viewer:{renderer:'turnkey-native'}},[room,asset,place]);
  const {id,placementEnvelope}=state.catalog.assets[0];
  const edit={type:'update_catalog_asset',id,placementEnvelope};
  const apply=correction=>applyModelOperations(state,[{...edit,...correction}]);
  assert.throws(()=>apply({id:'unknown'}),/Unknown catalog/);
  for (const field of ['name','widthMm','sha256','assetRevision','format','pose']) {
    assert.throws(()=>apply({[field]:'changed'}),/Unsupported field/);
  }
  for (const invalid of [null,undefined,{...placementEnvelope,color:'red'},{...placementEnvelope,support:'ceiling'},
    {...placementEnvelope,minMm:[0,0,Infinity]},{...placementEnvelope,maxMm:placementEnvelope.minMm},
    {...placementEnvelope,solids:[{minMm:[0,0,0],maxMm:[999,5,5]}]}]) {
    assert.throws(()=>apply({placementEnvelope:invalid}),error=>error.details?.path==='/operations/placementEnvelope');
  }
  assert.throws(()=>apply({placementEnvelope:{...placementEnvelope,minMm:[-200,-360,0]}}),/single cuboid bounds/);
  assert.throws(()=>apply({placementEnvelope:{...placementEnvelope,solids:[{minMm:[0,0,0],maxMm:[5,5,5]}]}}),/single cuboid bounds/);
  assert.throws(()=>editDesign(publicDesign(state),[edit]),error=>error.code==='unsupported_edit');
});

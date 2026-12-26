import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { nodeDesignStorage } from '../server/design-plugin.mjs';
import { createProjectStore } from '../server/project-store.mjs';
import { createProjectAssetService, createProjectUploadRegistry } from '../server/project-assets.mjs';
import { createProjectService, handleProjectRequest } from '../server/project-api.mjs';
import { projectBoardTools, setupTools } from '../server/project-board-tools.mjs';
import { projectBoardSnapshot } from '../shared/project-board.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');
const webp = Buffer.from('UklGRhwAAABXRUJQVlA4TBAAAAAvAkAAAAdQwChg/wMR0f8A','base64');
const photo = Buffer.from('UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoDAAIAAgA0JaACdLoAA5gA/u8pR8TxdvIb/6MP/xpH/GkfDmAAAA==','base64');
const commit='a'.repeat(40);
const state = {repository:{commit},viewer:{},design:{schemaVersion:1,geometryRevision:commit,instances:[]}};
const room = {id:'study',name:'Study',polygon:[[0,0],[1,0],[1,1]]};
const branch = 'main', projectId='sample';
function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(()=>db.close());
  const persistence = nodeDesignStorage(db);
  const store = createProjectStore({...persistence,projectId});
  let time=1;
  const blobs = new Map();
  const objects={
    put:(key,body,asset)=>blobs.set(key,{body,mimeType:asset.mimeType}),
    get:key=>blobs.get(key),
    delete:key=>blobs.delete(key)
  };
  const uploads = createProjectUploadRegistry({...persistence,objects,projectId,now:()=>time,ttlMs:10});
  const authorize = req => ['alice','bob'].includes(req.headers.get('Authorization')) && {actor:req.headers.get('Authorization')};
  const assets = createProjectAssetService({backend:uploads,authorize,projectId});
  const service = createProjectService({store,authorize,tools:projectBoardTools(store,uploads)});
  const root='https://example.test/api/projects/'+projectId;
  return {store,uploads,blobs,objects,fastForward:()=>{time+=20;},assetRead:(hash,token)=>assets(new Request(root+'/assets/'+hash,{headers:{Authorization:token}})),
    async upload(bytes) {
      const response=await assets(new Request(root+'/assets',{method:'POST',body:bytes,headers:{Authorization:'alice'}}));
      assert.equal(response.status,201); return response.json();
    },
    async call(name,input,token='alice',status=200) {
      const response=await handleProjectRequest(new Request(root+'/tools/'+name,{method:'POST',body:JSON.stringify(input),
        headers:{'Content-Type':'application/json',Authorization:token}}),service);
      const result=await response.json();
      assert.equal(response.status,status,JSON.stringify(result));
      return result;
    }};
}

test('account setup descriptors match project tools without executable handlers', () => {
  const tools=projectBoardTools(null,{uploadProjectImage:assert.fail});
  assert.deepEqual(setupTools.map(tool=>tool.name).sort(),['initialize_project','upload_project_image']);
  for (const descriptor of setupTools) {
    const {execute,mutates,...advertised}=tools.find(tool=>tool.name===descriptor.name);
    assert.equal(typeof execute,'function');
    assert.equal(mutates,true);
    assert.deepEqual(descriptor,advertised);
  }
  const {inputSchema}=setupTools.find(tool=>tool.name==='initialize_project');
  assert.deepEqual(inputSchema.required,['projectId','branch','operationId','state']);
});

test('initialize directly from supplied geometry, retry and map a verified plan later',async t=>{
  const f=fixture(t);
  const studio={id:'loft',levelId:'upper',name:'Loft',polygonMm:[[0,0],[4200,0],[4200,3500],[0,2600]]};
  const model={schemaVersion:1,levels:[{id:'upper',name:'Upper',elevationMm:3000}],rooms:[studio],openings:[],
    walls:studio.polygonMm.map((startMm,i)=>({id:'edge-'+i,roomIds:[studio.id],startMm,
      endMm:studio.polygonMm[(i+1)%4],heightMm:2700,thicknessMm:90}))};
  const setup={branch,operationId:'measure',state:{model,viewer:{},design:state.design}};
  async function reject(changes) {
    await f.call('initialize_project',{...setup,state:{...setup.state,...changes}},'alice',400);
    assert.deepEqual(f.store.listBranches(),[]);
  }
  await reject({...state,model:undefined});
  await reject({design:undefined});
  for (const changes of [
    {levels:[]}, {rooms:[]}, {rooms:[{...studio,polygonMm:null}]}, {rooms:[{...studio,polygonMm:[[0,0],[1,1],[2,2]]}]},
    {walls:[]}, {walls:[{...model.walls[0],levelId:'upper',roomIds:[]}]},
    {walls:[{...model.walls[0],heightMm:undefined}]}, {walls:[{...model.walls[0],thicknessMm:undefined}]},
  ]) await reject({model:{...model,...changes}});

  const uploaded=await f.upload(png);
  const floorPlan={id:'survey',assetId:uploaded.id,rooms:[{...room,id:studio.id,name:studio.name}]};
  await reject({boards:{assets:[{...uploaded,storageKey:'forged'}],
    floorPlans:[{...floorPlan,width:uploaded.width,height:uploaded.height}]}});
  await f.call('initialize_project',{...setup,floorPlan:{...floorPlan,assetId:'missing'}},'alice',400);
  await f.call('initialize_project',{...setup,floorPlan:null},'alice',400);
  assert.deepEqual(f.store.listBranches(),[]);

  const saved=await f.call('initialize_project',setup);
  assert.deepEqual(await f.call('initialize_project',setup),saved);
  const initial=f.store.getRevision(saved.revisionId).state;
  assert.deepEqual(initial.model,model);
  assert.deepEqual(initial.boards,{schemaVersion:1,assets:[],floorPlans:[],pins:[],memberships:[]});
  const mapped=await f.call('set_floor_plan',{branch,baseRevisionId:saved.revisionId,operationId:'map',floorPlan});
  const after=f.store.getRevision(mapped.revisionId).state;
  assert.deepEqual(after.model,model);
  assert.equal(after.boards.floorPlans[0].assetId,uploaded.id);
});

test('initialize with an uploaded plan, save exact photos through HTTP, reopen as two users and retry',async t=>{
  const f=fixture(t);
  const plan=await f.upload(png), side=await f.upload(photo), front=await f.upload(webp);
  const floorPlan={id:'level',assetId:plan.id,rooms:[room]};
  const setup={branch,operationId:'setup',state,floorPlan};
  await f.call('initialize_project',{...setup,floorPlan:{...floorPlan,assetId:front.id}},'alice',400);
  await f.call('initialize_project',{...setup,floorPlan:{...floorPlan,rooms:[]}},'alice',400);
  assert.deepEqual(f.store.listBranches(),[]);
  const init=await f.call('initialize_project',setup);
  assert.deepEqual(await f.call('initialize_project',setup),init);
  const original = 'https://shop.example/desk?finish=oak';
  let head=init.revisionId;
  const retry=[];
  for (const [id,asset] of [['first',front],['second',side]]) {
    const item={title:id,role:'inspiration',assetId:asset.id,sourceUrl:original,assistant:'example assistant',dateChecked:'2026-01-01',
      price:200,currency:'USD',dimensions:[{name:'width',value:24,unit:'in'}],rationale:'Fits the opening.'};
    const request={branch,roomId:room.id,baseRevisionId:head,operationId:id,items:[item]};
    const receipt=await f.call('save_pins',request);
    assert.equal(receipt.results[0].status,'created');
    assert.equal(new URL(receipt.roomLink,'https://example.test').searchParams.get('revision'),receipt.revisionId);
    head=receipt.revisionId; retry.push({request,receipt});
  }
  const third=await f.call('save_pins',{branch,roomId:room.id,baseRevisionId:head,operationId:'third',items:[{title:'Link only',role:'inspiration',sourceUrl:'https://shop.example/link'}]});
  const renamed=await f.call('set_floor_plan',{branch,baseRevisionId:third.revisionId,operationId:'rename',floorPlan:{...floorPlan,rooms:[{...room,name:'Office',polygon:[[0,0],[.8,0],[1,1]]}]}});
  for (const token of ['alice','bob']) {
    const {items}=await f.call('search_pins',{revisionId:renamed.revisionId,roomId:room.id},token);
    assert.deepEqual(items.map(r=>r.pin.title),['Link only','second','first']);
    assert.deepEqual(items.slice(1).map(r=>r.pin.assetId),[side.id,front.id]);
    assert(items.slice(1).every(r=>r.pin.sourceUrl===original && r.pin.savedBy==='alice' && r.pin.createdAt));
    for(const [asset,expected] of [[side,photo],[front,webp]]) {
      const response=await f.assetRead(asset.sha256,token);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()),expected);
    }
  }
  const changed=await f.call('attach_pin_image',{branch,baseRevisionId:renamed.revisionId,operationId:'attach',
    roomId:room.id,pinId:third.results[0].pinId,assetId:front.id});
  const read=await f.call('get_pin',{revisionId:changed.revisionId,pinId:third.results[0].pinId});
  assert.equal(read.pin.assetId,front.id); assert.equal(read.pin.sourceUrl,'https://shop.example/link');
  for(const {request,receipt} of retry) assert.deepEqual(await f.call('save_pins',request),receipt);
  const input={branch,roomId:room.id,baseRevisionId:changed.revisionId,operationId:'bad',items:[
    {title:'Unknown upload',role:'inspiration',assetId:'image:missing'},null]};
  const invalid=await f.call('save_pins',input);
  assert.equal(invalid.revisionId,changed.revisionId);
  assert.deepEqual(invalid.results.map(r=>r.status),['invalid','invalid']);
  assert.deepEqual(await f.call('save_pins',input),invalid);
  assert.equal((await f.assetRead(side.sha256,'outsider')).status,403);
  const before=f.store.getRevision(init.revisionId);
  assert.equal(before.state.boards.pins.length,0);
  f.fastForward(); assert.equal(await f.uploads.sweep(),0);
  assert.equal((await f.assetRead(front.sha256,'bob')).status,200);
});

test('cleanup after interrupted puts and concurrent replacement never deletes a new generation',async t=>{
  const f=fixture(t);
  const asset=await f.upload(png);
  f.fastForward();
  let release,started;
  const deleting=new Promise(resolve=>{started=resolve;});
  f.objects.delete=async key=>{started();await new Promise(resolve=>{release=resolve;});f.blobs.delete(key);};
  const sweep=f.uploads.sweep();
  await deleting;
  assert.equal(f.uploads.resolveAsset(asset.id),null);
  assert.deepEqual(await f.upload(png),asset);
  release(); await sweep;
  assert.equal(f.blobs.size,1);
  assert.equal((await f.assetRead(asset.sha256,'alice')).status,200);
  f.objects.delete=key=>f.blobs.delete(key);
  f.objects.put=async (key,bytes)=>{f.blobs.set(key,{body:bytes});throw new Error('Lost storage acknowledgement');};
  await assert.rejects(()=>f.upload(webp),/Lost storage/);
  assert.equal(f.blobs.size,1);
});

test('scoped board snapshot excludes other boards, unrelated assets and assignments',()=>{
  const assets=Array.from({length:1000},(_,i)=>({id:'a'+i}));
  const pins=assets.map((a,i)=>({id:'p'+i,assetId:a.id}));
  const memberships=pins.slice(0,-1).map((p,i)=>({id:'m'+i,pinId:p.id,roomId:i<2?'study':'hall'}));
  const full={pins,assets,memberships,floorPlans:[{id:'floor',assetId:'a999',rooms:[room,{...room,id:'hall'}]}]};
  const scoped=projectBoardSnapshot(full,'study');
  assert.equal(scoped.pins.length,2); assert.deepEqual(scoped.assets.map(a=>a.id),['a0','a1','a999']);
  assert.deepEqual(scoped.floorPlans[0].rooms,[room]);
  assert.deepEqual(projectBoardSnapshot(full,'inbox').pins,[pins.at(-1)]);
  assert.equal(projectBoardSnapshot(null,'study'),null);
  assert(Buffer.byteLength(JSON.stringify(scoped))<Buffer.byteLength(JSON.stringify(full))/100);
});

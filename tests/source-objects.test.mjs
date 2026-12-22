import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {BoxGeometry,Group,Mesh,ObjectLoader} from 'three';
import {decodePng} from 'image-in-browser';
import {publicGeometry,publicProjection} from '../hosted/worker-projection.mjs';
import {createProjectService} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {roomSourceObjects} from '../server/room-source-objects.mjs';
import {inspectSourceObjects,sourceBudget,sourceFootprints} from '../shared/source-footprints.mjs';
import {roomSourceMeshes} from '../shared/source-objects.mjs';

const encode=value=>Buffer.from(JSON.stringify(value));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const roomId='sunroom',projectId='orchard';
const mesh={id:'built-in',roomId,positionMm:[3000,1000,100],yawDeg:90,editableParameters:[]};
const box=()=>new Mesh(new BoxGeometry(1,.6,.5));

function furniture() {
  const group=new Group();
  const table=new Group();
  table.name='Private dining table';
  table.position.set(1,.3,-1);
  const top=box();
  top.name='Table top';
  table.add(top);
  const chair=box();
  chair.position.set(2,.3,-2);
  chair.userData.turnkeyObject={id:'seat-A',label:'Private seat label',kind:'chair',roomId};
  const hidden=box();
  hidden.name='Hidden desk';
  hidden.visible=false;
  const outside=box();
  outside.name='Other room bench';
  outside.userData.roomId='garden';
  const movable=box();
  movable.userData={itemId:'native-stool',furnitureName:'Already counted'};
  group.add(table,chair,hidden,outside,movable);
  group.updateMatrixWorld(true);
  return group.toJSON();
}

function fixture() {
  const doc=furniture(), key='d'.repeat(64);
  const model={schemaVersion:1,levels:[{id:'terrace',name:'Terrace',elevationMm:3900}],
    rooms:[{id:roomId,name:'Sunroom',levelId:'terrace',polygonMm:[[0,0],[4000,0],[4000,4000],[0,4000]]}],
    walls:[],openings:[],meshes:[{...mesh,assetRevision:key}]};
  const design={schemaVersion:1,geometryRevision:'fixture',instances:[
    {id:'native-stool',assetRevision:'stool',roomId,xMm:300,yMm:300,zMm:0,yawDeg:0}]};
  const catalog={assets:[{id:'stool',sha256:'a'.repeat(64)}]};
  const scene={model,design,catalog};
  const bytes=new Map([['scene.json',encode(scene)],['blobs/'+key,encode(doc)]]);
  const files=Object.fromEntries([...bytes].map(([path,body])=>[path,sha(body)]));
  const outputId=sha(encode(files));
  bytes.set('manifest.json',encode({files}));
  const reads=[];
  const state={...scene,source:{repositoryId:'orchard-private',commit:'c'.repeat(40),build:{outputId}},
    importProvenance:{sourceBindings:{parts:[{id:mesh.id,kind:'mesh',path:'parts/sun.mjs',furniturePath:'rooms/sunroom/list.csv'}]}}};
  const assets={sourceRepository:{id:state.source.repositoryId},readBuildFile(id,path,digest) {
    reads.push({id,path,digest});
    const body=bytes.get(path);
    return body && {size:body.length,body:new Response(body).body};
  }};
  return {doc,scene,state,outputId,bytes,reads,assets,key};
}

test('MCP distinguishes retained source objects from movable instances and draws the same revision', async()=>{
  const {state,assets,reads,outputId}=fixture();
  const reference=structuredClone(state);
  delete reference.source;
  reference.model.rooms[0].polygonMm=[[0,0],[8000,0],[8000,4000],[0,4000]];
  const store={projectId,supportedEditTypes:['add_window'],getRevision(id) {
    if (id==='wide-frame') return {id,state:reference};
    assert.equal(id,'saved');
    return {id,state};
  }};
  const service=createProjectService({store,geometryAssets:assets,sourceAuthoring:{projectId},authorize:()=>({actor:'member'})});
  async function call(name,options={}) {
    const request=new Request('https://example.test/mcp',{method:'POST',
      headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{projectId,roomId,revisionId:'saved',...options}}})});
    const {result}=await (await handleProjectMcpRequest(request,service)).json();
    assert.equal(result?.isError,false,JSON.stringify(result).slice(0,512));
    return result.structuredContent;
  }
  const context=await call('get_room_context');
  assert.equal(context.sourceObjectStatus,'available');
  assert.deepEqual(context.furniture.map(r=>r.id),['native-stool']);
  assert.deepEqual(context.sourceObjects.map(r=>r.label),['Private dining table','Private seat label']);
  const [table,seat]=context.sourceObjects;
  assert.equal(table.identity,'inferred');
  assert.deepEqual(table.nodePath,[0]);
  assert.equal(table.sourcePath,'parts/sun.mjs');
  assert.equal(table.furniturePath,'rooms/sunroom/list.csv');
  assert.equal(table.editMode,'source');
  assert.deepEqual(table.footprintMm,[[1750,1500],[2250,1500],[2250,2500],[1750,2500]]);
  assert.deepEqual(table.zRangeMm,[100,700]);
  assert.equal(seat.sourceId,'seat-A');
  assert.equal(seat.identity,'declared');
  assert.equal(seat.kind,'chair');
  assert.deepEqual(seat.nodePath,[1]);
  const plan=await call('render_room');
  assert.equal(plan.sourceObjectStatus,'available');
  assert.equal(plan.sourceFootprintCount,2);
  const png=decodePng({data:Buffer.from(plan.data,'base64')});
  const {r,g,b}=png.getPixel(293,240);
  assert.deepEqual([r,g,b],[22,125,111]);
  const comparison=await call('render_room',{cameraPreset:'floor-plan',frameRevisionId:'wide-frame'});
  assert.equal(comparison.frameRevisionId,'wide-frame');
  assert.equal(comparison.sourceFootprintCount,2);
  const framed=decodePng({data:Buffer.from(comparison.data,'base64')});
  const edge=framed.getPixel(154,240);
  assert.deepEqual([edge.r,edge.g,edge.b],[22,125,111]);
  const spatial=await call('render_room',{cameraPreset:'isometric',frameRevisionId:'wide-frame'});
  assert.equal(spatial.view,'isometric-schematic');
  assert.equal(spatial.sourceFootprintCount,undefined);
  assert.match(spatial.legend,/Source meshes, finishes and textures are omitted/);
  assert.equal(reads.length,9);
  assert.ok(reads.every(row=>row.id===outputId));
});

test('projected geometry keeps only public rendering hints and matches private floor bounds',async()=>{
  const {state,scene,assets,doc}=fixture();
  const result=await roomSourceObjects(state,roomId,assets);
  assert.ok(result.sourceObjects.every(row=>row.editMode==='read-only'));
  const projection=publicProjection(scene).scene;
  assert.deepEqual(roomSourceMeshes(projection,roomId),roomSourceMeshes(scene,roomId));
  const clean=publicGeometry(publicGeometry(doc));
  assert.doesNotMatch(JSON.stringify(clean),/Private|seat-A|turnkeyObject|furnitureName|parts\/sun/);
  const root=new ObjectLoader().parse(clean);
  const expected=result.sourceObjects.map(({footprintMm,zRangeMm})=>({footprintMm,zRangeMm}));
  assert.deepEqual(sourceFootprints(root,mesh,roomId,projection.design),expected);
  const resources=new Map(clean.geometries.map(g=>[g.uuid,g]));
  assert.deepEqual(sourceFootprints(clean.object,mesh,roomId,projection.design,resources),expected);
});

test('only itemId links typed furniture, and declared rooms survive repeated public projection',()=>{
  const design={instances:[{id:'private-seat'},{id:'scheduled-seat'}]};
  const fixed=box(), typed=box(), placed=box();
  fixed.userData={roomId:'garden',turnkeyPlacement:{id:'placement-a',roomId:'annex'},
    turnkeyObject:{id:'private-seat',roomId,label:'Private label'}};
  typed.userData={itemId:'scheduled-seat'};
  placed.userData={roomId:'garden',turnkeyPlacement:{id:'placement-b',roomId}};
  placed.position.x=2;
  const group=new Group().add(fixed,typed,placed);
  group.updateMatrixWorld(true);
  const expected=sourceFootprints(group,mesh,roomId,design);
  assert.equal(expected.length,2);
  assert.deepEqual(sourceFootprints(group,mesh,'garden',design),[]);
  let doc=group.toJSON();
  for(let pass=0;pass<2;pass++) {
    doc=publicGeometry(doc);
    assert.doesNotMatch(JSON.stringify(doc),/private-seat|placement-[ab]|Private label|turnkeyObject|turnkeyPlacement/);
    const root=new ObjectLoader().parse(doc);
    assert.deepEqual(sourceFootprints(root,mesh,roomId,design),expected);
    assert.deepEqual(sourceFootprints(root,mesh,'garden',design),[]);
    assert.deepEqual(sourceFootprints(root,mesh,'annex',design),[]);
  }
});

test('declared objects keep their own IDs and bounds beneath an inferred furniture group',()=>{
  const dining=new Group(), left=box(), right=box();
  dining.name='Dining table and chairs';
  left.userData.turnkeyObject={id:'seat-1'};
  right.userData.turnkeyObject={id:'seat-2'};
  right.position.x=2;
  dining.add(left,new Group().add(right));
  dining.updateMatrixWorld(true);
  const doc=dining.toJSON();
  const resources=new Map(doc.geometries.map(g=>[g.uuid,g]));
  const {objects,partial}=inspectSourceObjects(doc.object,mesh,roomId,null,resources);
  assert.equal(partial,false);
  assert.deepEqual(objects.map(row=>[row.sourceId,row.nodePath]),[['seat-1',[0]],['seat-2',[1,0]]]);
  const expected=objects.map(({footprintMm,zRangeMm})=>({footprintMm,zRangeMm}));
  assert.notDeepEqual(expected[0].footprintMm,expected[1].footprintMm);
  const projected=publicGeometry(publicGeometry(doc));
  assert.doesNotMatch(JSON.stringify(projected),/seat-[12]|turnkeyObject|Dining table/);
  assert.equal(projected.object.children[0].userData.sourceDeclared,true);
  assert.deepEqual(sourceFootprints(projected.object,mesh,roomId,null,resources),expected);
  assert.deepEqual(sourceFootprints(new ObjectLoader().parse(projected),mesh,roomId),expected);

  // A remaining untagged table still gets its own bounds, excluding the seats.
  const table=box();
  table.position.x=1;
  dining.add(table);
  dining.updateMatrixWorld(true);
  const mixed=inspectSourceObjects(dining,mesh,roomId);
  assert.equal(mixed.objects.length,3);
  assert.deepEqual(mixed.objects.find(row=>row.identity==='inferred').footprintMm,
    [[2750,1500],[3250,1500],[3250,2500],[2750,2500]]);
});

test('an invalid pinned output never substitutes native, current, or another room geometry',async()=>{
  for(const path of ['manifest.json','scene.json','blob']) {
    const {bytes,state,assets,key}=fixture();
    assets.retained={info(){assert.fail('unexpected retained read');}};
    bytes.set(path==='blob'?'blobs/'+key:path,encode({private:'tampered'}));
    assert.deepEqual(await roomSourceObjects(state,roomId,assets),{sourceObjects:[],sourceObjectStatus:'unavailable'});
  }
  const {scene}=fixture();
  scene.roomContext=[{meshId:mesh.id,roomId,omitted:true}];
  assert.deepEqual(roomSourceMeshes(scene,roomId),[]);
  const hash='b'.repeat(64);
  scene.roomContext=[{meshId:mesh.id,roomId,assetRevision:hash}];
  const presentation='f'.repeat(64);
  scene.presentationAssets={[hash]:presentation};
  assert.equal(roomSourceMeshes(scene,roomId)[0].hash,presentation);
  assert.deepEqual(roomSourceMeshes(scene,'other'),[]);
});

test('a generated source room resolves its builder using the exact Git snapshot',async()=>{
  const {state,assets,bytes,outputId}=fixture();
  const scene=JSON.parse(bytes.get('scene.json'));
  scene.model.meshes[0].id='source-room:'+roomId;
  bytes.set('scene.json',encode(scene));
  const {files}=JSON.parse(bytes.get('manifest.json'));
  files['scene.json']=sha(bytes.get('scene.json'));
  bytes.set('manifest.json',encode({files}));
  state.source.build.outputId=sha(encode(files));
  assert.notEqual(outputId,state.source.build.outputId);
  let read;
  assets.sourceRepository.read=(commit,path)=>{
    read={commit,path};
    return encode({rooms:{sunroom:{path:'parts/private-builder.mjs'}}});
  };
  const {sourceObjects}=await roomSourceObjects(state,roomId,assets,{canAuthor:true});
  assert.deepEqual(read,{commit:state.source.commit,path:'turnkey.source.json'});
  assert.ok(sourceObjects.every(r=>r.sourcePath==='parts/private-builder.mjs' && r.editMode==='source'));
  assets.sourceRepository.read=()=>{throw Error('Git outage');};
  const result=await roomSourceObjects(state,roomId,assets,{canAuthor:true});
  assert.ok(result.sourceObjects.every(r=>r.editMode==='read-only' && !r.sourcePath));
});

test('retained meshes without a build get a locator, with no invented bounds',async()=>{
  const {scene}=fixture(), body=encode(box().toJSON());
  scene.model.meshes[0].assetRevision=sha(body);
  const retained={info:()=>({mimeType:'application/json',byteLength:body.length}),get:()=>({body})};
  const {sourceObjects,sourceObjectStatus}=await roomSourceObjects(scene,roomId,{retained},{canAuthor:true});
  assert.equal(sourceObjectStatus,'available');
  assert.deepEqual(sourceObjects,[{id:'source:built-in:mesh',meshId:mesh.id,roomId,
    label:mesh.id,kind:'mesh',nodePath:[],identity:'mesh',editMode:'read-only'}]);
  const sourceRepository={bindingForRevision:id=>id==='captured'?
    {parts:[{kind:'mesh',id:mesh.id,path:'parts/retained.mjs'}]}:null};
  const lookup=revisionId=>roomSourceObjects(scene,roomId,{retained,sourceRepository},{canAuthor:true,revisionId});
  assert.equal((await lookup('captured')).sourceObjects[0].sourcePath,'parts/retained.mjs');
  assert.equal((await lookup('other')).sourceObjects[0].editMode,'read-only');
  const oversized={info:()=>({mimeType:'application/json',byteLength:9*1024*1024}),get:()=>assert.fail()};
  assert.equal((await roomSourceObjects(scene,roomId,{retained:oversized})).sourceObjectStatus,'unavailable');
});

test('unsupported, incomplete and over-budget geometry cannot produce partial outlines',()=>{
  const root=new Group();
  root.name='Wooden desk';
  root.add(box(),box());
  const result=inspectSourceObjects(root,mesh,roomId,null,null,{...sourceBudget(),nodes:2});
  assert.equal(result.partial,true);
  assert.equal(result.objects[0].footprintMm,undefined);
  root.children[1].type='SkinnedMesh';
  assert.deepEqual(sourceFootprints(root,mesh,roomId),[]);
});

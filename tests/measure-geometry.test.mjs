import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {BoxGeometry, BufferGeometry, Group, Mesh} from 'three';
import {createProjectService} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {DesignError} from '../shared/design.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const encode=value=>Buffer.from(JSON.stringify(value));
const projectId='orchard-annex';
const geometry={
  levels:[{id:'mezz',name:'Mezzanine',elevationMm:2000}],
  rooms:[{id:'loft',name:'Loft',levelId:'mezz',polygonMm:[[0,0],[3000,4000],[3000,0]]}],
  walls:[{id:'diagonal',startMm:[0,0],endMm:[3000,4000],roomIds:['loft'],heightMm:3000,thicknessMm:175}],
  openings:[{kind:'window',id:'aperture',wallId:'diagonal',offsetMm:300,widthMm:2000,heightMm:1000,sillMm:900}]
};
function project(state, assets) {
  const store={projectId,getRevision(id,{includeState}) {
    assert.equal(includeState,true);
    if (id!=='retained-revision') throw new DesignError(404,'not_found','Unknown revision.');
    return {id,state};
  }};
  const service=createProjectService({store,geometryAssets:assets,authorize:(_req,{action})=>{
    assert.equal(action,'read');return {actor:'reader'};
  }});
  return async (targets,extra={})=>{
    const args={projectId,revisionId:'retained-revision',targets,unit:'m',...extra};
    const request=new Request('https://synthetic.example/mcp',{method:'POST',headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'measure_geometry',arguments:args}})});
    const response=await (await handleProjectMcpRequest(request,service)).json();
    return response.result.structuredContent;
  };
}

test('measures selected, revision-pinned model geometry in explicit length and squared units',async()=>{
  const call=project({model:geometry});
  const targets=[{type:'room',id:'loft'},{type:'wall',id:'diagonal',faces:['left','right']},{type:'window',id:'aperture'}];
  const result=await call(targets);
  assert.equal(result.revisionId,'retained-revision');
  assert.equal(result.areaUnit,'m²');
  assert.equal(result.totalArea,34);
  const [floor,wall,opening]=result.items;
  assert.deepEqual(floor.surfaces,[{face:'floor',area:6}]);
  assert.equal(floor.dimensions.perimeter,12);
  assert.deepEqual(wall.surfaces,[{face:'left',area:13},{face:'right',area:13}]);
  assert.deepEqual(wall.deductedOpeningIds,['aperture']);
  assert.deepEqual(opening.dimensions,{width:2,height:1});
  const imperial=await call([targets[1]],{unit:'ft'});
  assert.ok(Math.abs(imperial.totalArea-26e6/304.8**2)<1e-10);
  assert.equal((await call([targets[1],targets[1]])).error.code,'invalid_arguments');
  assert.equal((await call([targets[0]],{revisionId:'other-revision'})).error.code,'not_found');
  assert.equal((await call([targets[0]],{unit:'gallons'})).error.code,'invalid_arguments');
});

test('reports selected IDs lacking data and withholds the total when coverage is incomplete',async()=>{
  const call=project({model:{...geometry,rooms:[...geometry.rooms,{id:'annex',polygonMm:null}]}});
  const result=await call([{type:'room',id:'loft'},{type:'room',id:'annex'},{type:'door',id:'aperture'}]);
  assert.equal(result.totalArea,null);
  assert.ok(result.items[0].surfaces);
  assert.match(result.items[1].issue,/footprint/);
  assert.match(result.items[2].issue,/not found/);
});

function cabinet(baked=false,width=.8){
  const box=new BoxGeometry(width,.5,.02);
  const panel=new Mesh(baked?new BufferGeometry().copy(box):box);
  panel.name='Upper cupboard door';panel.uuid='panel-node';
  const together=new Group();
  together.add(panel);
  together.scale.set(2,.5,1);
  together.rotation.z=Math.PI/3;
  together.updateMatrixWorld(true);
  return encode(together.toJSON());
}
const mesh=id=>({type:'mesh',id,nodeId:'panel-node',faces:['z+','z-']});
test('measures selected cabinet faces on retained boxes and indexed triangles under nested transforms',async()=>{
  for (const baked of [false,true]) {
    const bytes=cabinet(baked),sha=hash(bytes),asset={id:'cabinet-asset',sha256:sha,widthMm:1600,heightMm:250,depthMm:20};
    const state={model:{...geometry,meshes:[{id:'casework',assetRevision:sha}]},catalog:{assets:[asset]},
      design:{instances:[{id:'cupboard',assetRevision:asset.id,roomId:'loft'}]}};
    const call=project(state,{retained:{
      info:id=>id===sha?{mimeType:'application/json',byteLength:bytes.length}:null,
      get:async id=>id===sha?{body:bytes}:null
    }});
    const discovery=await call([{type:'furniture',id:'cupboard',nodeQuery:'cupboard'}]);
    assert.equal(discovery.items[0].nodes[0].nodeId,'panel-node');
    assert.deepEqual(discovery.items[0].dimensions,{width:1.6,height:.25,depth:.02});
    assert.equal(discovery.totalArea,null);
    const result=await call([mesh('casework')]);
    assert.equal(result.items[0].assetSha256,sha);
    assert.deepEqual(result.items[0].surfaces.map(row=>row.face),['z+','z-']);
    assert.ok(Math.abs(result.totalArea-.8)<1e-7);
  }
});

test('reads authored mesh measurements from the pinned build, detects tampering and never substitutes stale input geometry',async()=>{
  const bytes=cabinet(false,1.25),sha=hash(bytes);
  const baseline=hash(cabinet(false)), scene=encode({model:{meshes:[
    {id:'casework',assetRevision:baseline},
    {id:'obsolete-wall',assetRevision:baseline,replaces:{group:'walls',id:'demolished'}}
  ]},presentationAssets:{[baseline]:sha}});
  const files={'scene.json':hash(scene),['blobs/'+sha]:sha},output=hash(encode(files));
  const state={model:{...geometry,meshes:[{id:'casework',assetRevision:'b'.repeat(64)}]},source:{build:{outputId:output}}};
  const paths=new Map([['manifest.json',encode({files})],['scene.json',scene],['blobs/'+sha,bytes]]);
  const call=project(state,{readBuildFile:async(id,path,expectedHash,maxBytes)=>{
    assert.equal(id,output);assert.equal(expectedHash,files[path]??null);assert.ok(maxBytes>0);
    const body=paths.get(path);return body&&{size:body.length,body};
  }});
  const correct=await call([mesh('casework')]);
  assert.equal(correct.items[0].outputId,output);assert.ok(Math.abs(correct.totalArea-1.25)<1e-8);
  const inactive=await call([mesh('obsolete-wall')]);
  assert.equal(inactive.totalArea,null);
  assert.match(inactive.items[0].issue,/demolished/);
  paths.set('blobs/'+sha,cabinet(false,1.3));
  const invalid=await call([mesh('casework')]);
  assert.equal(invalid.totalArea,null);
  assert.match(invalid.items[0].issue,/digest/);
  paths.delete('scene.json');
  assert.match((await call([mesh('casework')])).items[0].issue,/unavailable/);
});

test('retained geometry discovery pages through repeated node names and tracks displayed geometry', async()=>{
  const group=new Group();
  const box=new BoxGeometry(.5,.3,.08);
  for (let i=0;i<42;i++) {
    const panel=new Mesh(box); panel.name='panel';panel.uuid='piece-'+i;group.add(panel);
  }
  const bytes=encode(group.toJSON()),sha=hash(bytes),retainedId=hash(cabinet(false));
  const state={model:{...geometry,meshes:[
    {id:'bank',assetRevision:retainedId},
    {id:'retired',assetRevision:retainedId,replaces:{group:'openings',id:'removed-opening'}}
  ]},presentationAssets:{[retainedId]:sha}};
  const call=project(state,{retained:{
    info:id=>id===sha?{mimeType:'application/json',byteLength:bytes.length}:null,
    get:async id=>id===sha?{body:bytes}:null
  }});
  const query={type:'mesh',id:'bank',nodeQuery:'panel'};
  const [first]=(await call([query])).items;
  assert.equal(first.nodes.length,40);assert.equal(first.nextNodeOffset,40);
  const [last]=(await call([{...query,nodeOffset:first.nextNodeOffset}])).items;
  assert.deepEqual(last.nodes.map(n=>n.nodeId),['piece-40','piece-41']);assert.equal(last.nextNodeOffset,null);
  const [retired]=(await call([mesh('retired')])).items;
  assert.match(retired.issue,/removed-opening/);
});

test('missing retained geometry reports the issue without discarding valid room results', async()=>{
  const sha='a'.repeat(64);
  const state={model:{...geometry,meshes:[{id:'casework',assetRevision:sha}]}};
  const call=project(state,{retained:{
    info:()=>({mimeType:'application/json',byteLength:42}),
    get:async()=>{throw new DesignError(503,'missing_blob','Missing retained object');}
  }});
  const result=await call([mesh('casework'),{type:'room',id:'loft'}]);
  assert.equal(result.totalArea,null);
  assert.match(result.items[0].issue,/unavailable/);
  assert.equal(result.items[1].surfaces[0].area,6);
});

test('the verified file digest can differ from the presentation asset ID', async()=>{
  const original=hash(cabinet()),logicalId=hash(cabinet(false,1.25));
  const display=cabinet(false,1.3),fileHash=hash(display);
  const scene=encode({model:{meshes:[{id:'casework',assetRevision:original}]},presentationAssets:{[original]:logicalId}});
  const files={'scene.json':hash(scene),['blobs/'+logicalId]:fileHash};
  const outputId=hash(encode(files));
  const paths=new Map([['manifest.json',encode({files})],['scene.json',scene],['blobs/'+logicalId,display]]);
  const call=project({source:{build:{outputId}}},{async readBuildFile(output,path,expected) {
    assert.equal(output,outputId);
    assert.equal(expected,files[path]??null);
    const body=paths.get(path);
    return {body,size:body.length};
  }});
  const result=await call([mesh('casework')]);
  assert.ok(Math.abs(result.totalArea-1.3)<1e-8);
  assert.equal(result.items[0].assetSha256,fileHash);
  assert.equal(result.items[0].logicalAssetId,logicalId);
  paths.set('blobs/'+logicalId,cabinet(false,1.4));
  assert.equal((await call([mesh('casework')])).totalArea,null);
});

test('catalog IDs that carry the digest can be measured on assets and their instances', async()=>{
  const bytes=cabinet(),sha=hash(bytes),id='sha256:'+sha;
  const call=project({catalog:{assets:[{id}]},design:{instances:[{id:'installed',assetRevision:id}]}},{retained:{
    info:digest=>digest===sha?{mimeType:'application/json',byteLength:bytes.length}:null,
    get:async digest=>digest===sha?{body:bytes}:null,
  }});
  for (const target of [{type:'catalog_asset',id},{type:'furniture',id:'installed'}]) {
    const result=await call([{...mesh('panel'),...target}]);
    assert.equal(result.items[0].assetSha256,sha);
    assert.ok(Math.abs(result.totalArea-.8)<1e-7);
  }
});

test('failed mesh verification consumes the request byte budget',async()=>{
  const bytes=Buffer.alloc(1024*1024);
  for (const assetRevision of [hash(bytes),'a'.repeat(64)]) {
    let reads=0;
    const call=project({model:{meshes:[{id:'panel',assetRevision}]}},{retained:{
      info:()=>({mimeType:'application/json',byteLength:bytes.length}),
      get:async()=>{reads++;return {body:bytes};},
    }});
    const result=await call(Array.from({length:12},()=>mesh('panel')));
    assert.equal(result.totalArea,null);
    assert.ok(reads<=8,'read '+reads+' MiB despite the 8 MiB request limit');
    assert.match(result.items.at(-1).issue,/byte limit/);
  }
});

test('a longer-than-declared geometry stream is cancelled before reading the rest',async()=>{
  const bytes=cabinet(),assetRevision=hash(bytes);
  let pulls=0,cancelled=false;
  const call=project({model:{meshes:[{id:'panel',assetRevision}]}},{retained:{
    info:()=>({mimeType:'application/json',byteLength:bytes.length}),
    get:async()=>({body:new ReadableStream({
      pull(controller) {
        if (++pulls>5) controller.close();
        else controller.enqueue(bytes);
      },
      cancel() {cancelled=true;}
    })})
  }});
  const result=await call([mesh('panel')]);
  assert.equal(result.totalArea,null);
  assert.ok(cancelled && pulls<=3);
});

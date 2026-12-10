import test from 'node:test';
import assert from 'node:assert/strict';
import {decodePng} from 'image-in-browser';
import {createProjectService} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';

const projectId = 'garden-annex';
const room = {id:'workshop',levelId:'courtyard',originMm:[100,200],yawDeg:90,
  polygonMm:[[0,0],[5000,0],[5000,3500],[0,3500]]};
const walls = room.polygonMm.map((startMm,i)=>({id:'edge-'+i,roomIds:[room.id],startMm,endMm:room.polygonMm[(i+1)%4],heightMm:2400,thicknessMm:100}));
const first = {id:'original',state:{model:{rooms:[room],walls,openings:[
  {id:'light',kind:'window',wallId:'edge-2',offsetMm:440,widthMm:900,heightMm:1100,sillMm:800},
]},design:{instances:[{id:'workbench',roomId:room.id,assetRevision:'bench-v1',xMm:1350,yMm:-1900,zMm:0,yawDeg:20}]},
catalog:{assets:[{id:'bench-v1',widthMm:1500,depthMm:700,heightMm:920,offsetMm:[0,350]}]}}};

function serviceFor(revisions,options={}) {
  const revisionsById = new Map(revisions.map(r=>[r.id,r]));
  return createProjectService({store:{projectId,supportedEditTypes:['add_window'],getRevision:id=>{
    assert.ok(revisionsById.has(id)); return revisionsById.get(id);
  }},authorize:()=>({actor:'reader'}),...options});
}
async function render(service,revisionId,options) {
  const args = {projectId,revisionId,roomId:room.id,...options};
  const response = await handleProjectMcpRequest(new Request('https://example.test/api/mcp',{
    method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'render_room',arguments:args}}),
  }),service);
  return (await response.json()).result;
}

function pixelsOf(imageBlock,r,g,b) {
  const result = [];
  const image = decodePng({data:Buffer.from(imageBlock.data,'base64')});
  for (const p of image) if (p.r===r && p.g===g && p.b===b) result.push(p.y*image.width+p.x);
  return result;
}

test('MCP room camera reuses position and scale from a pinned reference room',async()=>{
  const after = structuredClone(first);
  after.id = 'enlarged';
  after.state.model.rooms[0].polygonMm[0] = [-4200,-500];
  const differentLevel = structuredClone(first);
  differentLevel.id = 'relocated'; differentLevel.state.model.rooms[0].levelId = 'upper';
  const service = serviceFor([first,after,differentLevel]);
  const preset = {cameraPreset:'isometric'};
  const original = await render(service,first.id,preset);
  assert.equal(original.isError,false);
  assert.equal(original.structuredContent.view,'isometric-schematic');
  assert.equal(original.structuredContent.frameRevisionId,first.id);
  assert.equal(original.content[1].type,'image');
  assert.ok(pixelsOf(original.content[1],33,132,171).length>10,'window at its measured elevation');
  const furniture = pixelsOf(original.content[1],119,74,120);
  assert.ok(furniture.length>100,'the furniture has visible extent');
  const locked = await render(service,after.id,{...preset,frameRevisionId:first.id});
  assert.equal(locked.structuredContent.revisionId,after.id);
  assert.equal(locked.structuredContent.frameRevisionId,first.id);
  assert.deepEqual(pixelsOf(locked.content[1],119,74,120),furniture);
  const autoFit = await render(service,after.id,preset);
  assert.notDeepEqual(pixelsOf(autoFit.content[1],119,74,120),furniture);
  const reverse = await render(service,first.id,{cameraPreset:'isometric-reverse'});
  assert.notEqual(reverse.content[1].data,original.content[1].data);
  assert.equal((await render(service,first.id,{})).structuredContent.view,'floor-plan');
  assert.equal((await render(service,after.id,{frameRevisionId:differentLevel.id})).structuredContent.error.code,'incompatible_camera_frame');
  assert.equal((await render(service,first.id,{cameraPreset:'unknown'})).isError,true);
});

test('custom room renderer retains its original discovery schema and input',async()=>{
  let received;
  const service = serviceFor([first],{renderRoom(input) {
    received=input; return {mimeType:'image/png',data:'aGVsbG8='};
  }});
  const tool = service.listTools().find(t=>t.name==='render_room');
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(),['projectId','revisionId','roomId']);
  assert.equal((await render(service,first.id,{})).isError,false);
  assert.deepEqual(received,{revision:first,roomId:room.id});
  assert.equal((await render(service,first.id,{cameraPreset:'isometric'})).isError,true);
});

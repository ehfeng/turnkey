import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectService,handleProjectRequest,validateToolArguments} from '../server/project-api.mjs';
import {createProjectStore} from '../server/project-store.mjs';

const scope = {projectId:'orchard',branch:'main',roomId:'loft'};
const gap = {type:'clearance',instanceIds:['oak','elm']};
const bench = (id,xMm,roomId='loft')=>({id,roomId,assetRevision:'bench',xMm,yMm:1200,zMm:0,yawDeg:0});
const move = (id,xMm)=>({type:'move_furniture',id,pose:{xMm}});
const layout = (id,...edits)=>({id,edits});

function fixture(t,{source=false,validateState}={}) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const store = createProjectStore({...nodeDesignStorage(db),projectId:scope.projectId,validateState});
  const state = {
    model:{schemaVersion:1,levels:[{id:'hay',name:'Hay',elevationMm:0}],
      rooms:[{id:'loft',name:'Loft',levelId:'hay',polygonMm:[[0,0],[5000,0],[5000,4000],[0,4000]]},
        {id:'deck',name:'Deck',levelId:'hay',originMm:[5000,0],polygonMm:[[5000,0],[7000,0],[7000,4000],[5000,4000]]}],
      walls:[],openings:[]},
    design:{schemaVersion:1,geometryRevision:'survey',instances:[bench('oak',1000),bench('elm',3000),bench('ash',1000,'deck')]},
    catalog:{assets:[{id:'bench',widthMm:600,depthMm:400,heightMm:500,
      placementEnvelope:{support:'floor',minMm:[-300,-200,0],maxMm:[300,200,500]}}]},
    viewer:{},boards:{},...(source && {source:{}}),
  };
  const {revisionId:baseRevisionId} = store.initializeProject({actor:'owner',operationId:'seed',state});
  const service = createProjectService({store,authorize:(request,{action})=>{
    const actor = request.headers.get('Authorization');
    return actor && (action==='read' || actor==='writer') ? {actor} : null;
  }});
  const writes = ()=>db.prepare('SELECT total_changes() AS count').get().count;
  const input = {...scope,baseRevisionId,queries:[gap],candidates:[layout('west',move('oak',600))]};
  const post = (body,actor='reader',path='tools/evaluate_layouts')=>handleProjectRequest(
    new Request('https://example.test/api/projects/orchard/'+path,{method:'POST',
      headers:{'Content-Type':'application/json',Authorization:actor},body:JSON.stringify(body)}),service);
  return {store,service,writes,input,post};
}

test('read-only layout reports share a pinned base, isolate failures and follow input order',async t=>{
  const {service,writes,input,post} = fixture(t);
  const before = writes();
  const tool = service.listTools().find(row=>row.name==='evaluate_layouts');
  assert.equal(tool.annotations.readOnlyHint,true);
  const docs = await (await post({topic:'spatial'},'reader','tools/get_model_documentation')).json();
  assert.equal(docs.layoutExample.tool,tool.name);
  validateToolArguments(docs.layoutExample.arguments,tool.inputSchema);
  const response = await post({...input,candidates:[
    ...input.candidates,layout('missing',move('absent',1600)),layout('collision',move('elm',1100)),
    layout('east',move('elm',3500)),layout('remove',{type:'remove_furniture',id:'elm'}),
    layout('replace',{type:'remove_furniture',id:'elm'},{type:'place_furniture',instance:bench('elm',3200)}),
  ]});
  const report = await response.json();
  assert.equal(response.status,200,JSON.stringify(report));
  validateToolArguments(report,tool.outputSchema);
  const rows = report.candidates;
  assert.deepEqual(rows.map(row=>row.id),['west','missing','collision','east','remove','replace']);
  assert.deepEqual(rows.map(row=>row.status),['pass','blocked','blocked','pass','incomplete','pass']);
  assert.equal(rows[1].issues[0].kind,'unknown_instance');
  assert.ok(rows[2].issues.some(issue=>issue.kind==='solid_overlap'));
  assert.equal(rows[4].results[0].status,'unknown');
  assert.deepEqual([rows[0],rows[3],rows[5]].map(row=>row.results[0].distanceMm),[1800,1900,1600]);
  for (const row of [rows[0],rows[3],rows[5]]) assert.equal(row.results[0].previousDistanceMm,1400);
  assert.ok(rows.every(row=>!row.preview && !row.state));
  assert.equal(writes(),before);
});

test('preview PNGs are ephemeral, share the base camera and match a subsequent selected save',async t=>{
  const {service,writes,input,post} = fixture(t);
  const before = writes();
  const response = await post({...input,preview:true,candidates:[
    ...input.candidates,layout('collision',move('elm',1100)),layout('east',move('elm',3500)),
  ]});
  const report = await response.json();
  assert.equal(response.status,200,report.error?.message);
  validateToolArguments(report,service.listTools().find(row=>row.name==='evaluate_layouts').outputSchema);
  const [west,collision,east] = report.candidates;
  assert.equal(collision.preview,undefined);
  for (const {preview} of [west,east]) {
    assert.equal(preview.frameRevisionId,input.baseRevisionId);
    assert.equal(preview.cameraPreset,'isometric');
    assert.equal(preview.mimeType,'image/png');
    assert.equal(Buffer.from(preview.data,'base64').toString('hex',0,8),'89504e470d0a1a0a');
  }
  assert.notEqual(west.preview.data,east.preview.data);
  assert.equal(writes(),before);
  const save = {branch:input.branch,baseRevisionId:input.baseRevisionId,expectedHeadRevisionId:input.baseRevisionId,
    edits:input.candidates[0].edits,operationId:'choose-west'};
  assert.equal((await post(save,'reader','edits')).status,401);
  const receipt = await (await post(save,'writer','edits')).json();
  const rendered = await (await post({roomId:input.roomId,revisionId:receipt.revisionId,
    frameRevisionId:input.baseRevisionId,cameraPreset:'isometric'},'reader','tools/render_room')).json();
  assert.equal(rendered.data,west.preview.data);
  const after = writes();
  assert.deepEqual(await (await post(save,'writer','edits')).json(),receipt);
  assert.equal((await (await post(input)).json()).error.code,'branch_conflict');
  const other = {...save,operationId:'choose-east',edits:[move('elm',3500)]};
  const stale = await post(other,'writer','edits');
  assert.equal(stale.status,409);
  assert.equal((await stale.json()).error.details.currentHeadRevisionId,receipt.revisionId);
  assert.equal(writes(),after);
  delete other.expectedHeadRevisionId;
  assert.equal((await post(other,'writer','edits')).status,200);
});

test('layout evaluation restricts room, edit variants, candidate counts, query shape and access',async t=>{
  const {writes,input,post} = fixture(t);
  const before = writes();
  const row = input.candidates[0];
  const many = n=>Array.from({length:n},(_,index)=>({...row,id:String(index)}));
  for (const changes of [
    {candidates:[]},{candidates:many(51)},{candidates:many(4),preview:true},{candidates:[row,row]},
    {candidates:[layout('empty')]},{candidates:[layout('large',...Array(11).fill(move('elm',3300)))]},
    {candidates:[layout('wall',{type:'remove_wall',id:'south'})]},
    {candidates:[layout('extra',{...move('elm',2200),actor:'owner'})]},
    {queries:Array(33).fill(gap)},{queries:[{...gap,instanceIds:['elm','elm']}]},
    {queries:[{type:'wall_runs',wallId:'side',bottomMm:1,topMm:0}]},{projectId:'foreign'},
  ]) assert.equal((await post({...input,...changes})).status,400,JSON.stringify(changes));
  assert.equal((await post(input,'')).status,401);
  assert.equal((await post({...input,roomId:'unknown'})).status,404);
  const longQuery = {type:'clearance',instanceIds:['a'.repeat(1024),'b'.repeat(1024)]};
  const oversized = await post({...input,candidates:many(50),queries:Array(32).fill(longQuery)});
  assert.equal((await oversized.json()).error.code,'layout_result_too_large');
  const invalidRoom = await post({...input,candidates:[
    layout('into',move('ash',1100)),layout('out',{type:'move_furniture',id:'oak',pose:{roomId:'deck'}}),
    layout('new',{type:'place_furniture',instance:bench('pine',500,'deck')}),
  ]});
  for (const row of (await invalidRoom.json()).candidates) assert.equal(row.issues[0].kind,'outside_room');
  assert.equal(writes(),before);
});

test('layout evaluation uses publication validation, rejects source models and requires store support',async t=>{
  const {post,input,writes} = fixture(t,{validateState:state=>{
    if (state.design.instances.find(row=>row.id==='oak').xMm===600) return {valid:false,errors:['reserve space']};
  }});
  const before = writes();
  const result = await (await post(input)).json();
  assert.equal(result.candidates[0].issues[0].kind,'validation_failed');
  assert.equal(writes(),before);
  const source = fixture(t,{source:true,validateState:()=>true});
  assert.equal((await (await source.post(source.input)).json()).error.code,'source_build_required');
  const minimal = createProjectService({store:{projectId:scope.projectId}});
  assert.ok(!minimal.listTools().some(tool=>tool.name==='evaluate_layouts'));
});

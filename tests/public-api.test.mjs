import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {handlePublicApi} from '../server/public-api.mjs';
import {connectRpc,homeApp,origin} from './fixtures/home-app.mjs';
import {compareLayouts,writeComparison} from '../skills/turnkey-design/scripts/compare-layouts.mjs';

const roomId='sunroom',branch='main',move='lounge',anchor='sofa';
const minimum=1100;
function livingRoom() {
  // A rotated local frame, deliberately unrelated to the built-in demo.
  const levelId='courtyard';
  const polygonMm=[[7000,1000],[7000,7000],[2200,7000],[2200,1000]];
  const walls=polygonMm.map((startMm,i)=>({
    id:'wall-'+i,roomIds:[roomId],startMm,endMm:polygonMm[(i+1)%4],heightMm:2650,thicknessMm:100,
  }));
  const asset=(id,x,y,z)=>({id,widthMm:2*x,depthMm:2*y,heightMm:z,
    placementEnvelope:{support:'floor',minMm:[-x,-y,0],maxMm:[x,y,z]}});
  const placed=(id,xMm,yMm)=>({id,roomId,assetRevision:id,xMm,yMm,zMm:0,yawDeg:0});
  return {
    model:{schemaVersion:1,levels:[{id:levelId,name:'Courtyard',elevationMm:0}],
      rooms:[{id:roomId,name:'Living room',levelId,polygonMm,originMm:polygonMm[0],yawDeg:90}],
      walls,openings:[{id:'garden',wallId:'wall-0',kind:'window',offsetMm:1600,widthMm:2700,sillMm:800,heightMm:1300}],
      constraints:[{type:'minimum_clearance',id:'aisle',instanceIds:[move,anchor],minimumMm:minimum,priority:'required',source:'Owner request'}]},
    catalog:{assets:[asset(move,450,300,840),asset(anchor,1000,450,910),asset('table',500,320,400)]},
    design:{schemaVersion:1,geometryRevision:'measured',
      instances:[placed(move,1500,3500),placed(anchor,3000,950),placed('table',3000,2300)]},
  };
}
const post=(client,name,args)=>client.api(name,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(args)});
async function value(response) {
  const body=await response.json();
  assert.equal(response.status,200,JSON.stringify(body.error));
  assert.equal(response.headers.get('Cache-Control'),'no-store');
  return body;
}

async function fixture(t) {
  const app=homeApp(t);
  const cookie=await app.login('designer');
  const {project:{id:projectId}}=await app.directory.changeHome('designer','create',{
    name:'Conservatory',slug:'conservatory',requestId:'new',
  });
  const writer=await connectRpc(app.request,cookie);
  const reader=await connectRpc(app.request,cookie,'/mcp','turnkey:read');
  const {revisionId}=await value(await post(writer,'initialize_project',{
    projectId,branch,state:livingRoom(),operationId:'initial-survey',
  }));
  await app.settle();
  return {...app,reader,writer,projectId,revisionId,cookie};
}

test('hosted API uses account authorization, scopes, installed capabilities and domain HTTP errors',async t=>{
  const {request,reader,writer,projectId,revisionId,cookie}=await fixture(t);
  const path='openapi.json?projectId='+projectId;
  const anonymous=await request('/api/v1/'+path,{headers:{Cookie:cookie}});
  assert.equal(anonymous.status,401);
  assert.ok(anonymous.headers.get('WWW-Authenticate')?.includes('/mcp'));
  assert.equal((await reader.api(path,{headers:{Origin:'https://untrusted.example'}})).status,403);
  assert.equal((await reader.api('openapi.json?projectId=stranger')).status,404);
  assert.equal((await reader.api('list_branches')).status,405);
  assert.equal((await post(reader,'list_branches',{projectId:'stranger'})).status,404);
  assert.equal((await post(reader,'get_model_documentation',{projectId,topic:'tool/commit_changes'})).status,404);
  assert.equal((await post(writer,'commit_changes',{projectId})).status,404);
  assert.equal((await post(writer,'delete_home',{projectId})).status,404);
  const spec=await value(await reader.api(path));
  assert.equal(spec.servers[0].url,origin);
  assert.ok(spec.paths['/api/v1/evaluate_layouts'].post['x-turnkey-read-only']);
  assert.equal(spec.paths['/api/v1/commit_changes'],undefined);
  const {homes}=await value(await post(reader,'list_homes',{}));
  assert.equal(homes[0].projectId,projectId);
  const exampleTopic=await value(await post(reader,'get_model_documentation',{projectId,topic:'examples'}));
  assert.ok(exampleTopic.examples.every(row=>spec.paths['/api/v1/'+row.tool]));
  assert.equal((await value(await post(reader,'get_project_revision',{projectId,revisionId}))).$schema,undefined);
  const write={projectId,branch,baseRevisionId:revisionId,expectedHeadRevisionId:revisionId,
    operationId:'select-one',edits:[{type:'move_furniture',id:move,pose:{xMm:1000}}]};
  assert.equal((await post(reader,'apply_project_edits',write)).status,403);
  const receipt=await value(await post(writer,'apply_project_edits',write));
  assert.notEqual(receipt.revisionId,revisionId);
  assert.deepEqual(await value(await post(writer,'apply_project_edits',write)),receipt);
  const stale=await post(writer,'apply_project_edits',{...write,operationId:'stale'});
  assert.equal(stale.status,409);
  const {error}=await stale.json();
  assert.equal(error.code,'branch_conflict');
  assert.equal(error.details.currentHeadRevisionId,receipt.revisionId);
  await reader.revoke();
  assert.equal((await reader.api(path)).status,401);
});

test('50 layouts → three highest passing measured gaps, same camera and no saved change',async t=>{
  const {reader,projectId,revisionId,storage,request,cookie}=await fixture(t);
  const {sql}=storage(projectId);
  const snapshot=()=>[...sql.exec('SELECT total_changes() AS writes, head FROM project_branches WHERE project=?',projectId)];
  const before=snapshot();
  const calls=[];
  async function api(name,args) {
    const result=await value(await post(reader,name,args));
    if (name==='evaluate_layouts') calls.push({args,result});
    return result;
  }
  const report=await compareLayouts({projectId,branch,roomId,move,anchor,minimum},api);
  assert.deepEqual(calls.map(call=>call.args.candidates.length),[50,3]);
  const [{args,result},{args:preview}]=calls;
  assert.equal(new Set(args.candidates.map(c=>JSON.stringify(c.edits))).size,50);
  assert.ok(result.candidates.every(row=>!row.preview));
  assert.equal(report.evaluated,50);
  assert.ok(report.statuses.blocked>0);
  assert.ok(report.diagnostics.below_requested_gap>0);
  assert.ok(result.candidates.some(row=>row.constraints.some(rule=>rule.status!=='pass')));
  const sorted=result.candidates.filter(row=>row.status==='pass' && row.results[0].distanceMm>=minimum)
    .sort((a,b)=>b.results[0].distanceMm-a.results[0].distanceMm).slice(0,3);
  assert.equal(report.finalists.length,3);
  assert.deepEqual(report.finalists.map(row=>row.id),sorted.map(row=>row.id));
  assert.equal(new Set(report.finalists.map(row=>row.preview.data)).size,3);
  for (const row of report.finalists) {
    assert.equal(row.preview.frameRevisionId,revisionId);
    assert.equal(row.preview.cameraPreset,'isometric');
    assert.ok(row.gapMm>=minimum);
    assert.deepEqual(row.edits,args.candidates.find(candidate=>candidate.id===row.id).edits);
  }
  // Verify the same native operation and three image blocks in both MCP catalogs.
  const project=await connectRpc(request,cookie,'/api/projects/'+projectId+'/mcp','turnkey:read');
  for (const rpc of [reader,project]) {
    const {result:{tools}}=await (await rpc('tools/list',{})).json();
    const descriptor=tools.find(row=>row.name==='evaluate_layouts');
    assert.ok(descriptor.annotations.readOnlyHint && descriptor.outputSchema);
    const {result}=await (await rpc('tools/call',{name:'evaluate_layouts',arguments:preview})).json();
    assert.equal(result.isError,false);
    assert.deepEqual(result.structuredContent,calls[1].result);
    assert.deepEqual(result.content.slice(1).map(block=>block.data),report.finalists.map(row=>row.preview.data));
    assert.ok(!result.content[0].text.includes(report.finalists[0].preview.data));
  }
  assert.deepEqual(snapshot(),before);
  const root=await mkdtemp(join(tmpdir(),'turnkey-layout-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const out=join(root,'comparison');
  const summary=await writeComparison(report,out);
  assert.equal(summary.finalists.length,3);
  for (const row of summary.finalists) {
    const png=await readFile(join(out,row.file));
    assert.equal(png.subarray(1,4).toString(),'PNG');
    assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[640,480]);
  }
  assert.equal(JSON.parse(await readFile(join(out,'results.json'))).baseRevisionId,revisionId);
  assert.equal((await readFile(join(out,'index.html'),'utf8')).match(/<img /g).length,3);
});

test('public API reports unavailable coordinators without disclosing private responses',async()=>{
  for (const body of ['null','sensitive worker failure','{}']) {
    const service={authenticate:()=>({}),execute:()=>new Response(body,{status:503})};
    const response=await handlePublicApi(new Request(origin+'/api/v1/list_branches',{
      method:'POST',headers:{'Content-Type':'application/json'},body:'{"projectId":"courtyard"}',
    }),service);
    assert.equal(response.status,502);
    const result=await response.json();
    assert.equal(result.error.code,'coordinator_error');
    assert.doesNotMatch(result.error.message,/sensitive/);
  }
});

test('the comparison reports missing room geometry and preserves incomplete reasons',async()=>{
  const context={room:{},furniture:[{id:move,yawDeg:0},{id:anchor}]};
  const api=(name,args)=>({
    list_branches:{branches:[{name:branch,headRevisionId:'initial'}]},
    get_model_documentation:{editPath:'typed',tools:[{name:'evaluate_layouts'}]},
    get_room_context:context,
    evaluate_layouts:{candidates:args.candidates?.map(({id})=>({
      id,status:'incomplete',issues:[],warnings:[],results:[{status:'unknown',reason:'unmeasured'}],
    }))},
  })[name];
  const input={projectId:'private',branch,roomId,move,anchor,minimum};
  await assert.rejects(compareLayouts(input,api),/room outline/);
  context.room.polygonMm=[[0,0],[5000,0],[5000,5000],[0,5000]];
  const result=await compareLayouts(input,api);
  assert.equal(result.diagnostics.unmeasured,50);
  assert.deepEqual(result.finalists,[]);
});

test('the public API rejects sibling requests before calling a custom authenticator',async()=>{
  const calls=[];
  const service={authenticate(){ calls.push('authenticate'); return {}; }};
  for (const [method,route] of [['GET','openapi.json'],['POST','apply_project_edits']]) {
    for (const headers of [{'Sec-Fetch-Site':'same-site'},{Referer:'https://other.example/'},
        {Origin:origin,'Sec-Fetch-Site':'same-site'},{Upgrade:'websocket'}]) {
      const request=new Request(origin+'/api/v1/'+route,{method,headers:{...headers,Cookie:'session=fixture'}});
      const response=await handlePublicApi(request,service);
      assert.equal(response.status,403);
      assert.equal((await response.json()).error.code,'forbidden_origin');
    }
  }
  assert.deepEqual(calls,[]);
});

// node tests/benchmarks/project-calls.mjs [baseline checkout with dependencies]
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {nodeDesignStorage} from '../../server/design-plugin.mjs';

const projectId='gallery',actor={id:'member'},branch='main',createdAt='2026-01-01T00:00:00Z';
const warmups=5,rounds=31;
const roomId='annex',levelId='mezzanine';
const walls=Array.from({length:12},(_,i)=>({id:'w'+i,roomIds:[roomId],startMm:[i*3000,0],endMm:[(i+1)*3000,0],thicknessMm:160,heightMm:2700}));
const state={
  model:{schemaVersion:1,levels:[{id:levelId,name:'Mezzanine',elevationMm:2200}],
    rooms:[{id:roomId,name:'Annex',levelId,polygonMm:[[0,0],[36000,0],[36000,4000],[0,4000]]}],walls,openings:[]},
  records:{measurements:Array.from({length:1000},(_,i)=>({id:'height'+i,classification:'measured',normalizedMm:2700,rawValue:270,rawUnit:'cm',roomId}))},
  boards:{pins:Array.from({length:1000},(_,i)=>({id:'p'+i,title:'Listing '+i,sourceUrl:'https://example.test/'+i,notes:'a'.repeat(200)}))},
  viewer:{packageVersion:'fixture'},design:{schemaVersion:1,geometryRevision:'survey',instances:[]},catalog:{assets:[]},
};

async function fixture(root) {
  const load=name=>import(pathToFileURL(resolve(root,'server',name+'.mjs')));
  const {createProjectStore}=await load('project-store');
  const {createProjectService,handleProjectRequest}=await load('project-api');
  const {handleProjectMcpRequest}=await load('project-mcp');
  const db=new DatabaseSync(':memory:'), {sql,transaction}=nodeDesignStorage(db);
  let id=0,queries=0,rows=0;
  const store=createProjectStore({projectId,transaction,makeId:()=>'id'+(++id),now:()=>createdAt,
    sql:{exec(...args){const result=sql.exec(...args);queries++;rows+=result.length;return result;}}});
  const revisions=Array.from({length:2000},(_,i)=>({id:'r'+i,parentRevisionIds:i?['r'+(i-1)]:[],
    createdAt,actor:null,state:{repository:{commit:'a'.repeat(40)}}}));
  let head='initial';
  revisions.push({id:head,parentRevisionIds:[revisions.at(-1).id],createdAt,actor,completeness:'complete',state});
  store.importHistory({actor,operationId:'seed',revisions,branches:[{name:branch,headRevisionId:head}]});
  for (const {id} of revisions) store.createCheckpoint({actor,operationId:'save-'+id,name:id,revisionId:id});
  const service=createProjectService({store,authorize:()=>({actor})});
  const url='https://example.test/api/projects/'+projectId+'/';
  const api=path=>()=>handleProjectRequest(new Request(url+path),service);
  const mcp=(name,args)=>()=>handleProjectMcpRequest(new Request(url+'mcp',{method:'POST',
    headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json','MCP-Protocol-Version':'2025-06-18'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{projectId,...args}}})}),service);

  return {db,store,async sample(name,i) {
    const proposed={branch,baseRevisionId:head,edits:walls.map(({id})=>({type:'resize_wall',id,heightMm:2800+i}))};
    const run={
      branches:mcp('list_branches',{includeAccess:true}),
      documentation:mcp('get_model_documentation',{revisionId:head,topic:'coordinates'}),
      history:api('history?head='+head+'&limit=50'),
      neighbors:api('revisions/'+head+'/neighbors'),
      evaluate:mcp('evaluate_project_edits',proposed),
      single:mcp('apply_project_edits',{...proposed,operationId:'single'+i,edits:proposed.edits.slice(0,1)}),
      batch:mcp('apply_project_edits',{...proposed,operationId:'batch'+i}),
      compare:api('diff?from=initial&to='+head),
    }[name];
    queries=rows=0;
    const start=performance.now(),response=await run(),ms=performance.now()-start;
    const data=await response.json();
    assert.equal(response.status,200);
    if (data.jsonrpc) assert.equal(data.result?.isError,false,JSON.stringify(data.error??data.result?.structuredContent?.error));
    const output=data.jsonrpc?data.result.structuredContent:data;
    if (name==='documentation') assert.equal(output.editPath,'typed');
    if (name==='history') assert.equal(output.revisions.length,50);
    if (name==='evaluate') assert.equal(output.counts.issues,0);
    if (name==='single'||name==='batch') {
      assert.ok(output.revisionId && output.revisionId!==head);
      head=output.revisionId;
    }
    return {output,ms,queries,rows};
  }};
}
const targets=[];
if (process.argv[2]) targets.push(await fixture(process.argv[2]));
targets.push(await fixture(fileURLToPath(new URL('../../',import.meta.url))));
const results={};
for (const name of ['branches','documentation','history','neighbors','evaluate','single','batch','compare']) {
  const samples=targets.map(()=>[]);
  for (let i=0;i<warmups+rounds;i++) {
    let previous;
    for (const target of i%2?targets:targets.toReversed()) {
      const {output,...timing}=await target.sample(name,i);
      if (previous) assert.deepEqual(output,previous);
      previous=output;
      if (i>=warmups) samples[targets.indexOf(target)].push(timing);
    }
  }
  const stats=samples.map(rows=>Object.fromEntries(['ms','queries','rows'].map(key=>
    [key,+rows.map(row=>row[key]).sort((a,b)=>a-b)[Math.floor(rows.length/2)].toFixed(3)])));
  results[name]=stats.length===1?stats[0]:{before:stats[0],after:stats[1]};
}
const saved=targets.map(({store})=>store.branchSnapshot({branch}));
assert.deepEqual(saved[0],saved.at(-1));
assert.ok(saved[0].revision.state.model.walls.every(w=>w.heightMm===2800+warmups+rounds-1));
for (const {db} of targets) db.close();
console.log(JSON.stringify(results,null,2));

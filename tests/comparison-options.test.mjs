import {comparisonLink, readComparisonPair} from '../shared/saved-view.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {comparisonBranchList,comparisonHeads,initialComparisonBranches} from '../preview/project-comparison.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {createProjectService,handleProjectRequest} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';

const head = (name, id, day, ...roomIds) => ({
  name, headRevisionId:id, completeness:'complete', comparison:{createdAt:`2026-01-0${day}T00:00:00Z`,roomIds},
});

test('comparison links preserve two exact revisions and an optional bounded camera, never an invitation or branch', () => {
  const pose = {position:[7,6,5],target:[1,2,3],zoom:1.8};
  const link = comparisonLink('https://editor:secret@fixture.test/review?branch=main&token=stale#invite',
    'courtyard','v:a','v:b','reading',{...pose,token:'private'});
  assert.equal(link.href.split('?')[0],'https://fixture.test/design.html');
  assert.deepEqual(Object.fromEntries(link.searchParams),
    {projectId:'courtyard',revision:'v:a',compareTo:'v:b',room:'reading',camera:JSON.stringify(pose)});
  assert.deepEqual(readComparisonPair(link.searchParams,'v:a'),{compareTo:'v:b',initialPose:pose,initialSide:0});
  const alternate = comparisonLink(link, 'courtyard', 'v:a', 'v:b', 'reading', pose, 1);
  assert.equal(alternate.searchParams.get('side'),'b');
  assert.deepEqual(readComparisonPair(alternate.searchParams,'v:a'),{compareTo:'v:b',initialPose:pose,initialSide:1});
  assert.equal(comparisonLink(alternate, 'courtyard', 'v:a', 'v:b', 'reading', pose, 0).href,link.href);
  alternate.searchParams.append('side','a');
  assert.equal(readComparisonPair(alternate.searchParams,'v:a').initialSide,0);
  alternate.searchParams.set('side','unknown');
  assert.equal(readComparisonPair(alternate.searchParams,'v:a').initialSide,0);
  for (const camera of ['{','null','1'.repeat(513), JSON.stringify({...pose,zoom:0}),JSON.stringify({...pose,target:[0,0,1e20]})]) {
    link.searchParams.set('camera',camera);
    assert.equal(readComparisonPair(link.searchParams,'v:a').initialPose,undefined);
  }
  assert.equal(readComparisonPair(new URLSearchParams('revision=a&camera=bad'),'a'),undefined);
  for (const query of ['compareTo=b','revision=a&compareTo=a','revision=a&compareTo=', 'revision=other&compareTo=b',
      'revision=a&compareTo=b&compareTo=c', 'revision=a&compareTo=..', 'revision=a&compareTo=b%2Fc']) {
    assert.throws(()=>readComparisonPair(new URLSearchParams(query),'a'),/two different saved revisions/);
  }
});

test('room comparisons prefer recent, distinct room revisions while keeping history and aliases selectable', () => {
  const heads = [head('acceptance-1','a',6,'balcony'), head('acceptance-2','b',7,'balcony'),
    head('study','oak',2,'studio'), head('copy','oak',2,'studio'), head('plan','base',1),
    head('sketch','cedar',3,'studio'), {...head('archive','old',8,'studio'),completeness:'source-only'}];
  const options = {heads,target:'plan',targetHead:'base'};
  const ranked = comparisonHeads(options,'studio');
  assert.deepEqual(initialComparisonBranches(ranked),['plan','sketch','study']);
  assert.deepEqual(initialComparisonBranches(ranked,2),['plan','sketch']);
  assert.deepEqual(initialComparisonBranches(comparisonHeads(options,'')),['plan','acceptance-2','acceptance-1']);
  assert.deepEqual(new Set(ranked.map(row=>row.name)),new Set(heads.map(row=>row.name)));
  assert.equal(ranked.at(-1).name,'archive');
  const stale = comparisonHeads({...options,targetHead:'saved'},'studio');
  assert.equal(stale[0].headRevisionId,'saved');
  assert.equal(stale[0].pinned,true);
  assert.ok(stale.some(row=>row.headRevisionId==='base'));
  assert.deepEqual(initialComparisonBranches([ranked[0],ranked.at(-1)]),['plan','']);
});

test('older services can still open a comparison without metadata and access errors propagate', async () => {
  const requests = [];
  const result = await comparisonBranchList(async path => {
    requests.push(path);
    if (path.includes('?')) throw Object.assign(Error('Unknown option'),{status:400});
    return {branches:[]};
  });
  assert.deepEqual(requests,['/branches?includeComparison=true','/branches']);
  assert.deepEqual(result,{branches:[]});
  await assert.rejects(comparisonBranchList(async () => {throw Object.assign(Error('Sign in'),{status:403});}),/Sign in/);
});

test('HTTP and MCP list_branches opt in to compact measured scopes without hydrating branch states', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const queries = [];
  const projectId = 'roof-studio';
  const store = createProjectStore({projectId,sql:{exec:(query,...args)=>{
    queries.push(query);
    return db.prepare(query).all(...args);
  }},transaction:fn=>fn()});
  const createdAt = '2026-01-07T11:01:00Z';
  const commit = 'b'.repeat(40);
  const state = {repository:{commit},boards:{schemaVersion:1,floorPlans:[],pins:[],memberships:[]},design:{schemaVersion:1,geometryRevision:commit,instances:[]},viewer:{version:'fixture'}};
  const branches = Array.from({length:80},(_,i)=>({name:'copy-'+i,headRevisionId:'study'}));
  store.importHistory({actor:'importer',operationId:'seed',branches,
    revisions:[{id:'study',parentRevisionIds:[],actor:null,createdAt,completeness:'complete',state,
      intent:'Change a light',summaries:[{roomId:'studio',text:'Warmer light'},{roomId:null,text:'Common trim'}]}]});
  queries.length = 0;
  const enriched = store.listBranches({includeComparison:true});
  assert.equal(queries.length,1);
  assert.doesNotMatch(queries[0],/project_components/);
  assert.deepEqual(enriched[0],{...branches[0],completeness:'complete',comparison:{createdAt,roomIds:['studio']}});
  const service = createProjectService({store,authorize:()=>({actor:'member'})});
  async function get(query) {
    const response = await handleProjectRequest(new Request('https://example.test/api/projects/'+projectId+'/branches'+query),service);
    assert.equal(response.status,200);
    return response.json();
  }
  const ordinary = await get('');
  assert.deepEqual(ordinary.branches[0],{...branches[0],completeness:'complete'});
  assert.deepEqual(await get('?includeComparison=false'),ordinary);
  const requested = await get('?includeComparison=true');
  assert.deepEqual(requested.branches,enriched);
  const mcp = await handleProjectMcpRequest(new Request('https://example.test/mcp',{
    method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'list_branches',arguments:{projectId,includeComparison:true}}}),
  }),service);
  const {result} = await mcp.json();
  assert.equal(result.isError,false);
  assert.deepEqual(result.structuredContent,requested);
});

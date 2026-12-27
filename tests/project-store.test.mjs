import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createProjectStore } from '../server/project-store.mjs';
import { mergeProjectStates, diffProjectStates } from '../shared/project-merge.mjs';

const sha='a'.repeat(40), otherSha='b'.repeat(40);
const baseState=()=>({repository:{commit:sha},design:{schemaVersion:1,geometryRevision:sha,instances:[{id:'chair',roomId:'studio',assetRevision:'asset:oak',xMm:10,yMm:20,zMm:0,yawDeg:0}]},boards:{schemaVersion:1,floorPlans:[],pins:[],memberships:[]},viewer:{packageRevision:'fixture-1'}});
const actor={id:'owner'};
function fixture(options={}, onQuery) {
  const db=new DatabaseSync(':memory:'); let sequence=0;
  const sql={exec(query,...args) {
    const result=db.prepare(query).all(...args);
    onQuery?.(query,result.length);
    return result;
  }};
  const store=createProjectStore({projectId:'synthetic',sql,transaction(fn){db.exec('BEGIN IMMEDIATE');try {const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}},makeId:()=>`generated-${++sequence}`,now:()=> '2026-01-01T00:00:00Z',...options});
  store.importHistory({operationId:'seed',actor,revisions:[{id:'root',parentRevisionIds:[],createdAt:'2025-12-01T00:00:00Z',actor:null,message:'Imported',state:baseState(),completeness:'complete',source:{legacyDesignId:'old'}}],branches:[{name:'main',headRevisionId:'root'}]});
  return {store,db};
}
function edit(store,branch,expected,id,change) {const state=store.getRevision(expected).state;change(state);return store.commit({branch,expectedHeadRevisionId:expected,operationId:id,actor,state,message:id}).headRevisionId;}
function branch(store,name){store.createBranch({name,fromRevisionId:'root',operationId:'branch-'+name,actor});}
function plan(store,s,t){return store.prepareMerge({sourceBranch:'option',targetBranch:'main',expectedSourceHeadRevisionId:s,expectedTargetHeadRevisionId:t,operationId:`plan-${s}-${t}`,actor});}

test('resolving an edit/delete conflict preserves a frozen permit from either merge parent', t=>{
  const {store,db}=fixture(); t.after(()=>db.close());
  const permit={id:'survey',status:'draft',scope:'Studio'};
  const draft=edit(store,'main','root','draft',state=>{state.records={permits:[permit]};});
  store.createBranch({name:'option',fromRevisionId:draft,operationId:'branch',actor});
  const frozenRelease={revisionId:draft,artifacts:[{sha256:'1'.repeat(64)}]};
  const frozen=edit(store,'main',draft,'freeze',state=>{state.records.permits[0].frozenRelease=frozenRelease;});
  const removed=edit(store,'option',draft,'remove-draft',state=>{state.records.permits=[];});
  for (const [targetBranch,sourceBranch,target,source] of [['main','option',frozen,removed],['option','main',removed,frozen]]) {
    const prepared=store.prepareMerge({actor,operationId:'prepare-'+targetBranch,sourceBranch,targetBranch,expectedSourceHeadRevisionId:source,expectedTargetHeadRevisionId:target});
    assert.equal(prepared.conflicts.length,1);
    const conflict=prepared.conflicts[0];
    const resolved=store.resolveMerge({actor,operationId:'delete-'+targetBranch,planId:prepared.id,resolutions:{[conflict.id]:{choice:'delete'}}});
    assert.equal(resolved.conflicts.length,0);
    assert.equal(resolved.validation.errors[0].code,'frozen_release_changed');
    assert.throws(()=>store.commitMerge({actor,operationId:'publish-'+targetBranch,planId:resolved.id}),e=>e.code==='merge_blocked');
    assert.equal(store.listBranches().find(b=>b.name===targetBranch).headRevisionId,target);
  }
  const prepared=plan(store,removed,frozen);
  const kept=store.resolveMerge({actor,operationId:'keep',planId:prepared.id,resolutions:{[prepared.conflicts[0].id]:{choice:'target'}}});
  const published=store.commitMerge({actor,operationId:'publish-preserved',planId:kept.id,summary:'Keep the frozen permit'});
  assert.deepEqual(store.getRevision(published.revisionId).state.records.permits[0].frozenRelease,frozenRelease);
});

test('immutable components, exact retries and actor/payload reuse checks',()=>{
  const {store}=fixture();const original=store.getRevision('root');
  const input={branch:'main',expectedHeadRevisionId:'root',operationId:'move',actor,message:'Move chair',state:baseState()};input.state.design.instances[0].xMm=100;
  const result=store.commit(input);assert.deepEqual(store.commit(input),result);
  assert.equal(store.getRevision('root').state.design.instances[0].xMm,10);
  assert.equal(store.getRevision(result.revisionId).components.repository,original.components.repository);
  assert.notEqual(store.getRevision(result.revisionId).components.design,original.components.design);
  assert.throws(()=>store.commit({...input,actor:{id:'intruder'}}),e=>e.code==='operation_reused');
  input.state.design.instances[0].xMm=200;assert.throws(()=>store.commit(input),e=>e.code==='operation_reused');
  assert.equal(store.events().events.filter(x=>x.type==='project.revision_committed').length,1);
});
test('revision reads batch requested components and edits only look up changed values', t=>{
  const reads=[];
  const {store,db}=fixture({},(query,count)=>{
    if (/SELECT.*project_components/s.test(query)) reads.push(count);
  });
  t.after(()=>db.close());
  // The SQL adapter can return the batched rows in any order.
  db.exec('PRAGMA reverse_unordered_selects=ON');
  reads.length=0;
  assert.deepEqual(store.getRevision('root').state,baseState());
  assert.deepEqual(store.getRevision('root',{kinds:['viewer','boards']}).state,{viewer:baseState().viewer,boards:baseState().boards});
  assert.deepEqual(store.getRevision('root',{kinds:[]}).state,{});
  assert.deepEqual(reads,[4,2]);

  reads.length=0;
  const {revisionId}=store.applyEdits({actor,operationId:'move',branch:'main',baseRevisionId:'root',
    edits:[{type:'move_furniture',id:'chair',pose:{xMm:100}}]});
  assert.deepEqual(reads,[4,0]); // parent state and a single new design
  reads.length=0;
  const comparison=store.compare({from:'root',to:revisionId});
  assert.deepEqual(reads,[4,1]);
  assert.deepEqual(comparison.changes.map(c=>c.path),['/design/instances/@chair/xMm']);
  assert.deepEqual(comparison.groups[0].roomIds,['studio']);
});
test('stale CAS and validator failures roll back every publication row',()=>{
  const {store,db}=fixture({validateState(state){if(state.design.instances[0].xMm<0)throw Error('Outside room');}});
  const one=edit(store,'main','root','one',s=>s.design.instances[0].xMm=50);
  const before=db.prepare('SELECT count(*) AS n FROM project_revisions').get().n;
  assert.throws(()=>edit(store,'main','root','stale',s=>s.design.instances[0].xMm=80),e=>e.code==='branch_conflict');
  assert.throws(()=>edit(store,'main',one,'invalid',s=>s.design.instances[0].xMm=-1),/Outside room/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM project_revisions').get().n,before);
  assert.equal(store.events().events.length,2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM project_operations').get().n,2);
});
test('a merge and its owner decision publish atomically, including retries',t=>{
  const {store,db}=fixture({mainOwner:'owner'});
  t.after(()=>db.close());
  branch(store,'option');
  const changed=edit(store,'option','root','move',s=>s.design.instances[0].xMm=300);
  const proposal=plan(store,changed,'root');
  const input={actor,planId:proposal.id,operationId:'accept',summary:'Move the chair'};
  const before=store.listBranches();
  const counts=()=>['project_revisions','project_operations'].map(table=>db.prepare('SELECT count(*) AS n FROM '+table).get().n);
  const original=counts();
  assert.throws(()=>store.declineProposal({...input,actor:{id:'editor'}}),e=>e.code==='protected_branch');
  assert.throws(()=>store.commitMerge({actor,planId:proposal.id,operationId:'accept'}),e=>e.code==='invalid_proposal');
  assert.throws(()=>store.commitMerge({...input,summary:'  '}),e=>e.code==='invalid_proposal');
  db.exec("CREATE TRIGGER fail_decision BEFORE INSERT ON project_decisions BEGIN SELECT RAISE(ABORT,'failed decision insert'); END");
  assert.throws(()=>store.commitMerge(input),/failed decision insert/);
  assert.deepEqual(store.listBranches(),before);
  assert.deepEqual(counts(),original);
  assert.deepEqual(store.listDecisions(),[]);
  assert.equal(store.getProposal(proposal.id).status,'open');
  db.exec('DROP TRIGGER fail_decision');
  const result=store.commitMerge(input);
  assert.deepEqual(store.commitMerge(input),result);
  assert.equal(store.listDecisions().length,1);
  const decision=store.getDecision(result.decisionId);
  assert.equal(decision.mergedRevisionId,result.revisionId);
  assert.equal(store.getRevision(result.revisionId).decisionId,decision.id);
  assert.equal(decision.rationale,undefined);
  assert.equal(store.getProposal(proposal.id).status,'accepted');
});

test('a legacy plan stays readable without inventing a proposal or decision',t=>{
  const {store,db}=fixture();
  t.after(()=>db.close());
  branch(store,'option');
  const original=plan(store,'root','root');
  db.exec('DELETE FROM project_proposals');
  assert.equal(store.getMergePlan(original.id).id,original.id);
  const input={actor,planId:original.id,summary:'Review old plan',operationId:'legacy'};
  for(const decide of [store.commitMerge,store.declineProposal])
    assert.throws(()=>decide(input),e=>e.code==='proposal_review_required');
  assert.deepEqual(store.listDecisions(),[]);
  assert.deepEqual(store.listProposals(),[]);
});

test('three-way merge retains independent stable-ID changes and both parents',()=>{
  const {store}=fixture();branch(store,'option');
  const a=edit(store,'main','root','target',s=>s.boards.pins.push({id:'lamp',title:'Lamp'}));
  const b=edit(store,'option','root','source',s=>s.design.instances[0].yawDeg=90);
  const merge=plan(store,b,a);assert.equal(merge.conflicts.length,0);assert.equal(merge.validation.valid,true);
  const input={planId:merge.id,operationId:'merge',actor,summary:'Adopt the option'};const result=store.commitMerge(input);
  assert.deepEqual(store.commitMerge(input),result);
  const revision=store.getRevision(result.revisionId);assert.deepEqual(revision.parentRevisionIds,[a,b]);
  assert.equal(revision.state.boards.pins[0].id,'lamp');assert.equal(revision.state.design.instances[0].yawDeg,90);
  assert.equal(store.listBranches().find(x=>x.name==='option').headRevisionId,b);
});
test('edit/delete conflict resolutions create immutable plans',()=>{
  const {store}=fixture();branch(store,'option');
  const a=edit(store,'main','root','target',s=>s.design.instances[0].xMm=90);
  const b=edit(store,'option','root','source',s=>s.design.instances=[]);
  const merge=plan(store,b,a);assert.equal(merge.conflicts[0].kind,'edit/delete');assert.equal(merge.conflicts[0].entityId,'chair');
  assert.equal(merge.conflicts[0].present.source,false);
  assert.throws(()=>store.commitMerge({planId:merge.id,operationId:'blocked',actor}),e=>e.code==='merge_blocked');
  const resolved=store.resolveMerge({planId:merge.id,resolutions:{[merge.conflicts[0].id]:{choice:'source'}},operationId:'resolve',actor});
  assert.equal(store.getMergePlan(merge.id).conflicts.length,1);assert.equal(resolved.previousPlanId,merge.id);assert.equal(resolved.conflicts.length,0);
  assert.deepEqual(store.getRevision(store.commitMerge({planId:resolved.id,operationId:'merge',actor,summary:'Keep the deletion'}).revisionId).state.design.instances,[]);
});
test('both merge heads are guarded and stale plans stay readable',()=>{
  for(const changedBranch of ['main','option']){
    const {store}=fixture();branch(store,'option');const merge=plan(store,'root','root');
    edit(store,changedBranch,'root','later',s=>s.boards.pins.push({id:'later'}));
    assert.throws(()=>store.commitMerge({planId:merge.id,operationId:'merge',actor}),e=>e.code==='branch_conflict');
    assert.equal(store.getMergePlan(merge.id).id,merge.id);
    assert.equal(store.getProposal(merge.id).status,'stale');
    assert.deepEqual(store.listDecisions(),[]);
  }
});
test('same-field and add/add conflicts never use silent last-writer wins',()=>{
  const base={pins:[{id:'x',title:'old'}]},target={pins:[{id:'x',title:'ours'},{id:'new',title:'a'}]},source={pins:[{id:'new',title:'b'},{id:'x',title:'theirs'}]};
  const merge=mergeProjectStates(base,target,source);assert.equal(merge.conflicts.length,3);
  assert.deepEqual(new Set(merge.conflicts.map(x=>x.kind)),new Set(['value','add/add','ordering']));
  assert.throws(()=>mergeProjectStates(base,target,source,{'/missing':{choice:'target'}}),e=>e.code==='unknown_conflict');
});
test('repository/geometry change requires validator and invalid merge blocks',()=>{
  const {store}=fixture();assert.throws(()=>edit(store,'main','root','geometry',s=>{s.repository.commit=otherSha;s.design.geometryRevision=otherSha;}),e=>e.code==='geometry_validation_required');
  const validated=fixture({validateState(s,p,context){if(context.kind==='merge-preview')return {valid:false,errors:['Placement no longer fits']};}}).store;
  branch(validated,'option');const changed=edit(validated,'option','root','geometry',s=>{s.repository.commit=otherSha;s.design.geometryRevision=otherSha;});
  const merge=plan(validated,changed,'root');assert.equal(merge.validation.valid,false);assert.throws(()=>validated.commitMerge({planId:merge.id,operationId:'merge',actor}),e=>e.code==='merge_blocked');
});
test('revert records a new commit; history pagination stays pinned to head',()=>{
  const {store}=fixture();const a=edit(store,'main','root','one',s=>s.design.instances[0].xMm=77);
  const input={branch:'main',expectedHeadRevisionId:a,revisionId:'root',operationId:'restore',actor};const result=store.revert(input);assert.deepEqual(store.revert(input),result);
  const restored=store.getRevision(result.revisionId);assert.deepEqual(restored.state,baseState());assert.deepEqual(restored.parentRevisionIds,[a]);
  const first=store.history({head:result.revisionId,limit:1});const second=store.history({head:result.revisionId,cursor:first.nextCursor,limit:1});assert.equal(second.revisions[0].id,a);
  assert.throws(()=>store.history({head:'root',cursor:first.nextCursor}),e=>e.code==='invalid_cursor');
  assert.equal(store.compare({from:'root',to:result.revisionId}).changes.length,0);
});
test('import preserves source-only ancestry, null actors, and is repeatable',()=>{
  const {store}=fixture();const input={operationId:'import',actor,revisions:[{id:'git:child',parentRevisionIds:['git:parent'],createdAt:'2020-01-02',actor:null,state:{repository:{commit:otherSha}},source:{gitParents:['parent']}},{id:'git:parent',parentRevisionIds:[],createdAt:'2020-01-01',actor:null,state:{repository:{commit:sha}}}],branches:[{name:'archive',headRevisionId:'git:child'}]};
  assert.equal(store.importHistory(input).importedRevisions,2);assert.equal(store.importHistory(input).importedRevisions,2);
  assert.equal(store.importHistory({...input,operationId:'another-import'}).importedRevisions,0);
  assert.equal(store.getRevision('git:child').actor,null);assert.equal(store.getRevision('git:child').completeness,'source-only');
  assert.throws(()=>store.commit({branch:'archive',expectedHeadRevisionId:'git:child',state:baseState(),operationId:'bad-upgrade',actor}),e=>e.code==='incomplete_revision');
  assert.equal(store.history({head:'git:child'}).revisions.length,2);
});
test('import collision, missing parents, cycles and branch conflict are all atomic',()=>{
  for(const mode of ['collision','missing','cycle','branch']) {
    const {store,db}=fixture();const rev={id:'new',parentRevisionIds:[],createdAt:'2020-01-01',actor:null,state:{repository:{commit:sha}}};
    if(mode==='collision')rev.id='root';if(mode==='missing')rev.parentRevisionIds=['missing'];if(mode==='cycle')rev.parentRevisionIds=['new'];
    assert.throws(()=>store.importHistory({operationId:'bad',actor,revisions:[rev],branches:mode==='branch'?[{name:'main',headRevisionId:'new'}]:[]}));
    assert.equal(db.prepare('SELECT count(*) AS n FROM project_revisions').get().n,1);assert.equal(store.events().events.length,1);
  }
});
test('unsafe and non-JSON values cannot enter immutable state',()=>{
  const {store}=fixture();
  assert.throws(()=>edit(store,'main','root','nan',s=>s.design.instances[0].xMm=NaN),e=>e.code==='invalid_state');
  assert.throws(()=>edit(store,'main','root','duplicate',s=>s.boards.pins=[{id:'a'},{id:'a'}]),e=>e.code==='duplicate_id');
  assert.throws(()=>edit(store,'main','root','proto',s=>s.extra=JSON.parse('{"__proto__":{}}')),e=>e.code==='invalid_state');
});
test('criss-cross ancestry requires an explicit supported base; no arbitrary winner',()=>{
  const {store}=fixture();
  const revisions=[{id:'a',parentRevisionIds:['root']},{id:'b',parentRevisionIds:['root']},{id:'ab',parentRevisionIds:['a','b']},{id:'ba',parentRevisionIds:['b','a']}].map(r=>({...r,createdAt:'2020-01-01',actor:null,state:baseState(),completeness:'complete'}));
  store.importHistory({operationId:'cross',actor,revisions,branches:[{name:'cross-a',headRevisionId:'ab'},{name:'cross-b',headRevisionId:'ba'}]});
  assert.throws(()=>store.prepareMerge({sourceBranch:'cross-a',targetBranch:'cross-b',expectedSourceHeadRevisionId:'ab',expectedTargetHeadRevisionId:'ba',operationId:'plan-cross',actor}),e=>e.code==='ambiguous_merge_base'&&e.details.baseRevisionIds.length===2);
});
test('merge planning reads a long shared history a bounded number of times', t=>{
  let revisionReads=0,readRows=0;
  const {store,db}=fixture({}, (query,count)=>{
    if (query.includes('FROM project_revisions')) {revisionReads++;readRows+=count;}
  });
  t.after(()=>db.close());
  const archiveLength=200;
  const revision=(id,parent)=>({id,parentRevisionIds:[parent],createdAt:'2020-01-01',actor:null,state:baseState(),completeness:'complete'});
  const archive=Array.from({length:archiveLength},(_,i)=>revision(`archive-${i}`,i===0?'root':`archive-${i-1}`));
  const fork=archive.at(-1).id;
  store.importHistory({operationId:'long-history',actor,revisions:[...archive,revision('east-tip',fork),revision('west-tip',fork)],branches:[
    {name:'east',headRevisionId:'east-tip'},{name:'west',headRevisionId:'west-tip'}
  ]});

  revisionReads=0;
  const merge=store.prepareMerge({actor,operationId:'long-merge',sourceBranch:'east',targetBranch:'west',expectedSourceHeadRevisionId:'east-tip',expectedTargetHeadRevisionId:'west-tip'});
  assert.equal(merge.baseRevisionId,fork);
  assert.equal(merge.validation.valid,true);
  assert.ok(revisionReads>0 && revisionReads<10,`${revisionReads} revision reads for ${archiveLength} shared imports`);

  // An edit just behind the head stops at its base. A page loads only its rows.
  const move=(operationId,baseRevisionId,xMm)=>store.applyEdits({actor,operationId,branch:'east',baseRevisionId,edits:[{type:'move_furniture',id:'chair',pose:{xMm}}]});
  move('first-move','east-tip',50);
  revisionReads=0;
  assert.throws(()=>move('late-move','east-tip',60),e=>e.code==='edit_conflict');
  assert.ok(revisionReads<10,`${revisionReads} revision reads for an edit one revision behind`);
  revisionReads=readRows=0;
  const page=store.history({head:'east-tip',limit:5});
  assert.deepEqual(page.revisions.map(row=>row.id),['east-tip',...[199,198,197,196].map(i=>'archive-'+i)]);
  assert.equal(revisionReads,1);
  assert.equal(readRows,6); // one lookahead for nextCursor
});
test('history pages follow insertion order across merges without repeats or unrelated tips', t=>{
  const {store,db}=fixture();t.after(()=>db.close());
  const revision=(id,...parentRevisionIds)=>({id,parentRevisionIds,createdAt:'2020-01-01',actor:null,state:baseState(),completeness:'complete'});
  store.importHistory({operationId:'options',actor,branches:[],revisions:[
    revision('east','root'),revision('west','root'),revision('a','east'),revision('b','east'),
    revision('first','a','west'),revision('unrelated','west'),revision('second','b','first')
  ]});
  const head='second',ids=[];
  let cursor=null;
  do {
    const page=store.history({head,limit:2,cursor});
    ids.push(...page.revisions.map(r=>r.id));
    cursor=page.nextCursor;
  } while (cursor);
  assert.deepEqual(ids,['second','first','b','a','west','east','root']);
  assert.deepEqual(store.revisionNeighbors({revisionId:'west'}).children.map(r=>r.id),['unrelated','first']);
  assert.deepEqual(store.revisionNeighbors({revisionId:'second'}).children,[]);
  assert.throws(()=>store.history({head:'missing'}),{code:'not_found'});
  assert.deepEqual(store.history({head,cursor:JSON.stringify({head,offset:99})}).revisions,[]);
  db.exec("UPDATE project_revisions SET document=json_set(document,'$.parentRevisionIds[0]','missing') WHERE id='second'");
  assert.throws(()=>store.history({head}),{code:'not_found'});
});
test('historical reads and caller mutation cannot rewrite retained state',()=>{
  const {store}=fixture();const read=store.getRevision('root');read.state.design.instances[0].xMm=9999;
  assert.equal(store.getRevision('root').state.design.instances[0].xMm,10);
  assert.deepEqual(store.receipt('seed').branches,[{name:'main',headRevisionId:'root'}]);
});
test('stable-ID sequence merges independent insertions and exposes incompatible order',()=>{
  const list=ids=>({items:ids.map(id=>({id}))});
  const insertion=mergeProjectStates(list(['a','b']),list(['a','x','b']),list(['a','b','y']));
  assert.equal(insertion.conflicts.length,0);assert.deepEqual(insertion.candidate.items.map(x=>x.id),['a','x','b','y']);
  const base=list(['a','b','c']),target=list(['b','a','c']),source=list(['a','c','b']);
  const merge=mergeProjectStates(base,target,source);assert.equal(merge.conflicts.length,1);assert.equal(merge.conflicts[0].kind,'ordering');
  const resolved=mergeProjectStates(base,target,source,{[merge.conflicts[0].id]:{choice:'source'}});assert.deepEqual(resolved.candidate,source);
  assert.deepEqual(diffProjectStates(base,target).map(x=>x.path),['/items/$order']);
});
test('direct store callers cannot bypass project scope or revision schema',()=>{
  const {store}=fixture();
  assert.throws(()=>store.commit({projectId:'different',branch:'main',expectedHeadRevisionId:'root',operationId:'wrong-project',actor,state:baseState()}),e=>e.code==='project_mismatch');
  assert.throws(()=>store.commit({branch:'main',expectedHeadRevisionId:'root',operationId:'bad-message',actor,state:baseState(),message:{untyped:true}}),e=>e.code==='invalid_revision');
  assert.throws(()=>edit(store,'main','root','bad-boards',s=>s.boards='latest'),e=>e.code==='incomplete_state');
  assert.throws(()=>store.importHistory({operationId:'wrong-import',actor,revisions:[{projectId:'different',id:'wrong',parentRevisionIds:[],createdAt:'2020-01-01',actor:null,state:{repository:{commit:sha}}}],branches:[]}),e=>e.code==='project_mismatch');
  assert.equal(store.listBranches()[0].headRevisionId,'root');assert.equal(store.events().events.length,1);
});

test('reviewed hydration creates an editable child and preserves historical uncertainty',()=>{
  const seen=[];const {store}=fixture({validateState(state,parent,context){seen.push(context);if(context.kind==='project.hydrated'&&context.reconstruction.note==='reject')return false;}});
  const source={id:'historical-source',parentRevisionIds:[],createdAt:'2020-01-01',actor:null,state:{repository:{commit:sha},design:null,boards:null,viewer:{availability:'source'}},completeness:'source-only'};
  store.importHistory({operationId:'old-source',actor,revisions:[source],branches:[{name:'historical-option',headRevisionId:source.id}]});
  const input={branch:'historical-option',expectedHeadRevisionId:source.id,operationId:'hydrate',actor,state:baseState(),reconstruction:{kind:'authored-reconstruction',sourceRevisionId:source.id,note:'Rebuilt from retained authored schedule and validated artifact.',boardState:'initialized-empty'}};
  input.state.viewer=source.state.viewer;
  const result=store.hydrate(input);assert.deepEqual(store.hydrate(input),result);
  const child=store.getRevision(result.revisionId);assert.equal(child.completeness,'complete');assert.deepEqual(child.parentRevisionIds,[source.id]);assert.deepEqual(child.reconstruction,input.reconstruction);
  const original=store.getRevision(source.id);assert.equal(original.completeness,'source-only');assert.equal(original.state.design,null);assert.equal(original.actor,null);
  assert.equal(seen.at(-1).kind,'project.hydrated');assert.equal(store.events().events.at(-1).type,'project.hydrated');
  const next=edit(store,'historical-option',child.id,'continue-design',state=>state.design.instances[0].xMm=70);assert.equal(store.getRevision(next).state.design.instances[0].xMm,70);
  assert.throws(()=>store.hydrate({...input,operationId:'stale'}),error=>error.code==='branch_conflict');
  assert.throws(()=>store.hydrate({...input,reconstruction:{...input.reconstruction,note:'changed'}}),error=>error.code==='operation_reused');
});
test('hydration fails closed without validator and cannot rewrite recorded layout or geometry',()=>{
  for(const mode of ['no-validator','recorded-change','geometry-change','fake-empty','validator-failure']) {
    const {store}=fixture(mode==='no-validator'?{}:{validateState(_state,_parent,context){return context.kind!=='project.hydrated'||mode!=='validator-failure';}});
    const source={id:'old-layout',parentRevisionIds:[],createdAt:'2020-01-01',actor:null,state:{...baseState(),boards:null},completeness:'source-only'};
    store.importHistory({operationId:'old',actor,revisions:[source],branches:[{name:'old-option',headRevisionId:source.id}]});
    const input={branch:'old-option',expectedHeadRevisionId:source.id,operationId:'hydrate',actor,state:baseState(),reconstruction:{kind:'recorded-layout',sourceRevisionId:source.id,note:'Preserve recorded layout',boardState:'initialized-empty'}};
    if(mode==='recorded-change')input.state.design.instances[0].xMm=400;
    if(mode==='geometry-change')input.state.repository.commit=otherSha;
    if(mode==='fake-empty')input.state.boards.pins.push({id:'invented'});
    assert.throws(()=>store.hydrate(input));assert.equal(store.listBranches().find(b=>b.name==='old-option').headRevisionId,source.id);assert.equal(store.events().events.filter(e=>e.type==='project.hydrated').length,0);
  }
});

test('hydration preserves all recorded components and their provenance', () => {
  const {store} = fixture({validateState: () => true});
  const state = baseState();
  state.repository.ref = 'archived';
  state.boards.pins.push({id:'recorded'});
  state.evidence = {document:'layout-v1'};
  const source = {id:'archived', state:{...state, design:null}, parentRevisionIds:[], actor:null, createdAt:'2020-01-01'};
  store.importHistory({operationId:'import', actor, revisions:[source], branches:[{name:'archive', headRevisionId:source.id}]});
  const input = {branch:'archive', expectedHeadRevisionId:source.id, operationId:'hydrate', actor, state,
    reconstruction:{sourceRevisionId:source.id, kind:'authored-reconstruction', boardState:'supplied-recorded', note:'Reviewed layout'}};

  for (const component of ['repository','boards','viewer','evidence']) {
    const changed = structuredClone(state);
    if (component === 'evidence') delete changed.evidence;
    else if (component === 'repository') delete changed.repository.ref;
    else changed[component] = {};
    assert.throws(() => store.hydrate({...input, state:changed}),
      error => error.code === 'recorded_component_changed' && error.details.component === component);
  }
  assert.throws(() => store.hydrate({...input, reconstruction:{...input.reconstruction, boardState:'initialized-empty'}}),
    error => error.code === 'board_origin_mismatch');
  const child = store.getRevision(store.hydrate(input).revisionId);
  assert.deepEqual(child.state, state);
  assert.equal(child.components.boards, store.getRevision(source.id).components.boards);
});

test('independent hydrations merge recorded edits and resolve differing reconstructions', () => {
  const {store} = fixture({validateState: () => true});
  const state = baseState();
  const source = {id:'old', state:{repository:state.repository, design:null, viewer:state.viewer},
    parentRevisionIds:[], actor:null, createdAt:'2020-01-01'};
  const branches = ['left','right'].map(name => ({name, headRevisionId:source.id}));
  store.importHistory({operationId:'import', actor, revisions:[source], branches});
  const prepare = (left, right, operationId) => store.prepareMerge({actor, operationId,
    targetBranch:'left', expectedTargetHeadRevisionId:left, sourceBranch:'right', expectedSourceHeadRevisionId:right});
  const hydrate = branch => store.hydrate({branch, expectedHeadRevisionId:source.id, operationId:'hydrate-'+branch, actor, state,
    reconstruction:{kind:'authored-reconstruction', boardState:'initialized-empty', sourceRevisionId:source.id, note:'Review'}}).revisionId;
  const left = hydrate('left');
  assert.throws(() => prepare(left, source.id, 'premature'), error => error.code === 'incomplete_revision');
  const right = hydrate('right');
  const equalPlan = prepare(left, right, 'equal-reconstructions');
  assert.deepEqual(equalPlan.conflicts, []);
  assert.equal(equalPlan.validation.valid, true);

  const leftEdit = edit(store, 'left', left, 'edit-left', s => {s.viewer.a = 1; s.design.instances[0].xMm = 30;});
  const rightEdit = edit(store, 'right', right, 'edit-right', s => {s.viewer.b = 2; s.design.instances[0].xMm = 40;});
  const plan = prepare(leftEdit, rightEdit, 'divergent');
  assert.deepEqual(plan.conflicts.map(c => [c.id, c.kind, c.present.base]), [['/design','add/add',false]]);
  const resolved = store.resolveMerge({actor, operationId:'resolve', planId:plan.id, resolutions:{'/design':{choice:'source'}}});
  const merged = store.getRevision(store.commitMerge({actor, operationId:'publish', planId:resolved.id, summary:'Choose the source design'}).revisionId);
  assert.deepEqual(merged.parentRevisionIds, [leftEdit,rightEdit]);
  assert.deepEqual(merged.state.viewer, {...state.viewer, a:1, b:2});
  assert.equal(merged.state.design.instances[0].xMm, 40);
  assert.deepEqual(store.getRevision(source.id).state, source.state);
});

test('option graph, protected branch deletion and retained fork and merge navigation', t => {
  const {store,db} = fixture(); t.after(() => db.close());
  for (const name of ['amber','birch','copper']) branch(store,name);
  const tips = ['amber','birch','copper'].map((name,index) => edit(store,name,'root','rev-'+name,s => s.design.instances[0].yawDeg=index+8));
  const cp = store.createCheckpoint({revisionId:tips[2],actor,name:'Copper trial',operationId:'cp'});
  const request = {actor,branch:'copper',expectedHeadRevisionId:tips[2],operationId:'remove'};
  assert.throws(() => store.deleteBranch({...request,expectedHeadRevisionId:'root'}), e => e.code==='branch_conflict');
  assert.throws(() => store.deleteBranch({...request,branch:'main',expectedHeadRevisionId:'root'}), e => e.code==='protected_branch');
  const removed = store.deleteBranch(request);
  assert.deepEqual(store.deleteBranch(request),removed);
  assert.equal(store.getCheckpoint(cp.id).revisionId,tips[2]);
  assert.deepEqual(store.revisionNeighbors({revisionId:'root'}).children.map(r=>r.id).sort(), [...tips].sort());
  const merge = store.prepareMerge({sourceBranch:'amber',targetBranch:'main',expectedSourceHeadRevisionId:tips[0],
    expectedTargetHeadRevisionId:'root',actor,operationId:'prepare'});
  const {revisionId} = store.commitMerge({planId:merge.id,actor,operationId:'accept',summary:'Accept the reviewed plan'});
  const graph = store.branchTree();
  assert.deepEqual(graph.nodes.find(n=>n.id===revisionId).ancestors,['root',tips[0]]);
  assert.equal(graph.branches.some(entry=>entry.name==='copper'),false);
  assert.equal(graph.nodes.some(node=>node.id===tips[2]),true);
  assert.deepEqual(store.revisionNeighbors({revisionId}).parents.map(r=>r.id),['root',tips[0]]);
  assert.equal(store.events().events.filter(e=>e.type==='branch.deleted').length,1);
});

test('import refuses explicit unsupported revision formats without advancing any branch', t=>{
  const {store,db}=fixture(); t.after(()=>db.close());
  const raw={id:'external',parentRevisionIds:[],createdAt:'2026-01-01',actor:null,state:{repository:{commit:sha}}};
  const input={actor,operationId:'transfer',branches:[{name:'archive',headRevisionId:'external'}]};
  for(const schemaVersion of [2,'1',null]) {
    assert.throws(()=>store.importHistory({...input,revisions:[{...raw,schemaVersion}]}),
      error=>error.code==='unsupported_revision_schema' && error.details.revisionId==='external');
    assert.equal(store.listBranches().length,1);
    assert.throws(()=>store.getRevision('external'),{code:'not_found'});
  }
  store.importHistory({...input,revisions:[{...raw,schemaVersion:1}]});
  assert.equal(store.getRevision('external').schemaVersion,1);
  db.prepare("UPDATE project_revisions SET document=json_remove(document,'$.schemaVersion') WHERE id='external'").run();
  const legacy=store.getRevision('external');
  assert.equal(legacy.schemaVersion,1);
  assert.equal(store.importHistory({...input,operationId:'repeat',revisions:[legacy]}).importedRevisions,0);
  const child=edit(store,'main','root','move',s=>s.design.instances[0].xMm=45);
  db.prepare("UPDATE project_revisions SET document=json_set(document,'$.schemaVersion',2) WHERE id IN ('external',?)").run(child);
  assert.throws(()=>store.revisionNeighbors({revisionId:'root'}),{code:'unsupported_revision_schema'});
  assert.throws(()=>store.getRevision('external'),{code:'unsupported_revision_schema'});
});

test('history import preserves merge and restore provenance while rebinding component IDs', t=>{
  const {store,db}=fixture(); t.after(()=>db.close());
  branch(store,'option');
  const left=edit(store,'option','root','move-left',s=>s.design.instances[0].xMm=30);
  const right=edit(store,'main','root','move-right',s=>s.design.instances[0].xMm=70);
  const pending=plan(store,left,right);
  const resolved=store.resolveMerge({actor,operationId:'resolve',planId:pending.id,
    resolutions:{[pending.conflicts[0].path]:{choice:'source'}}});
  const merge=store.commitMerge({actor,operationId:'merge',planId:resolved.id,summary:'Keep the option placement'}).revisionId;
  const restored=store.revert({actor,operationId:'reset',branch:'main',expectedHeadRevisionId:merge,revisionId:'root'}).revisionId;
  const revisions=[restored,merge,left,right].map(id=>store.getRevision(id));
  const dest=fixture({makeId:()=>crypto.randomUUID()}); t.after(()=>dest.db.close());
  const input={actor,operationId:'import',revisions,branches:[{name:'archive',headRevisionId:restored}]};
  dest.store.importHistory(input);
  for (const {components,...expected} of revisions) {
    const {components:local,...actual}=dest.store.getRevision(expected.id);
    assert.notDeepEqual(local,components);
    assert.deepEqual(actual,expected);
  }
  assert.equal(dest.store.importHistory({...input,operationId:'retry'}).importedRevisions,0);
});

test('component IDs are bound to their kind, including on partial reads', t=>{
  const {store,db}=fixture(); t.after(()=>db.close());
  db.prepare("UPDATE project_revisions SET document=json_set(document,'$.components.boards',json_extract(document,'$.components.viewer')) WHERE id='root'").run();
  assert.throws(()=>store.getRevision('root',{kinds:['boards']}),{code:'missing_component'});
  assert.throws(()=>store.getRevision('root'),{code:'missing_component'});
  assert.deepEqual(store.getRevision('root',{kinds:['viewer','design']}).state.viewer,baseState().viewer);
});

test('unsupported furniture fields cannot silently disappear on save or history import', t=>{
  const {store,db}=fixture(); t.after(()=>db.close());
  for(const target of ['design','instance']) {
    const state=baseState();
    const row=target==='design'?state.design:state.design.instances[0];
    row.rotationDeg=90;
    const check=err=>err.code==='invalid_design' && err.details.path.endsWith('/rotationDeg');
    assert.throws(()=>store.commit({branch:'main',expectedHeadRevisionId:'root',operationId:'bad-save',actor,state}),check);
    assert.throws(()=>store.importHistory({actor,operationId:'bad-import',branches:[],revisions:[
      {id:'external',createdAt:'2026-01-01',actor:null,parentRevisionIds:[],state}
    ]}),check);
  }
  assert.equal(store.listBranches()[0].headRevisionId,'root');
});

test('replacements are scoped, authorized and atomic even when a merge would otherwise succeed',t=>{
  const {store,db}=fixture({mainOwner:actor.id});
  t.after(()=>db.close());
  branch(store,'option');
  const source=edit(store,'option','root','move',s=>s.design.instances[0].xMm=600);
  const prepare=(operationId,targetBranch='main')=>store.prepareMerge({sourceBranch:'option',targetBranch,
    expectedSourceHeadRevisionId:source,expectedTargetHeadRevisionId:'root',operationId,actor});
  const early=prepare('early');
  const first=prepare('first');
  const original=store.declineProposal({planId:first.id,actor,operationId:'no',summary:'Keep the seating',choices:[
    {summary:'Retain this chair',objectIds:['chair']},
    {summary:'Keep the walkway open',roomIds:['studio'],rationale:'Leave space for a stroller.'},
  ]});
  const [chair,walkway]=original.choices;
  // A decline changes a pending review's context, even though no geometry moved.
  assert.deepEqual(early.relatedDecisions,[]);
  for(const plan of [prepare('early'),store.getMergePlan(early.id),store.getProposal(early.id)])
    assert.deepEqual(plan.relatedDecisions,[original]);
  assert.deepEqual(store.relatedDecisions({roomIds:['studio'],objectIds:['different']})[0].choices,[walkway]);
  assert.deepEqual(store.relatedDecisions({roomIds:['elsewhere']}),[]);
  branch(store,'other');
  const separate=prepare('separate','other');
  for(const replacement of [{supersedesChoiceIds:[chair.id]},{supersedesDecisionIds:[original.id]}]) {
    assert.throws(()=>store.declineProposal({planId:separate.id,actor:{id:'other'},operationId:'unauthorized',
      summary:'Reverse a main decision',...replacement}),{code:'protected_branch'});
  }
  const accept={planId:early.id,actor,operationId:'yes',summary:'Adjust seating'};
  for (const invalid of [
    {choices:[{summary:' '}]}, {choices:[{summary:'Missing room',roomIds:['typo']}]},
    {choices:[{summary:'Missing chair',objectIds:['typo']}]}, {supersedesChoiceIds:['unknown']},
    {supersedesDecisionIds:[original.id,'unknown']}, {supersedesDecisionIds:[original.id],supersedesChoiceIds:[chair.id]},
    {supersedesChoiceIds:[chair.id],choices:[{summary:'Twice',supersedesChoiceIds:[chair.id]}]},
  ]) {
    assert.throws(()=>store.commitMerge({...accept,...invalid}),e=>e.status===400 || e.status===404);
    assert.equal(store.getProposal(early.id).status,'open');
    assert.deepEqual(store.listDecisions(),[original]);
  }
  const later=prepare('later');
  const decision=store.declineProposal({actor,operationId:'instead',planId:later.id,
    summary:'Choose a different chair',supersedesChoiceIds:[chair.id]});
  assert.throws(()=>store.commitMerge({...accept,supersedesChoiceIds:[chair.id]}),{code:'decision_superseded'});
  assert.equal(store.getProposal(early.id).status,'open');
  const approved=store.commitMerge({...accept,supersedesDecisionIds:[original.id,decision.id]});
  const previous=store.getDecision(original.id);
  assert.equal(previous.choices[0].supersededById,decision.id);
  assert.equal(previous.choices[1].supersededById,approved.decisionId);
  assert.deepEqual(store.relatedDecisions({roomIds:['studio']}).map(d=>d.id),[approved.decisionId]);
});

test('history room and object filters apply to the same choice and default scope follows the diff',t=>{
  const {store,db}=fixture();
  t.after(()=>db.close());
  branch(store,'option');
  const source=edit(store,'option','root','arrange',s=>{
    s.design.instances[0].xMm=400;
    s.design.instances.push({...s.design.instances[0],id:'bench',roomId:'porch'});
  });
  const proposal=plan(store,source,'root');
  const result=store.commitMerge({planId:proposal.id,actor,operationId:'yes',summary:'Arrange seating',
    choices:[{summary:'Keep the bench',objectIds:['bench']},{summary:'Move the chair',objectIds:['chair']}]});
  assert.deepEqual(store.listDecisions({roomId:'porch',objectId:'chair'}),[]);
  assert.deepEqual(store.listDecisions({roomId:'studio',objectId:'chair'}),[store.getDecision(result.decisionId)]);
  assert.deepEqual(store.relatedDecisions({roomIds:['porch']})[0].choices.map(c=>c.summary),['Keep the bench']);
  const next=edit(store,'option',source,'adjust',s=>s.design.instances[0].xMm=550);
  const second=plan(store,next,result.revisionId);
  assert.deepEqual(second.objectIds,['chair']);
  const declined=store.declineProposal({planId:second.id,actor,operationId:'no',summary:'Leave as is',
    choices:[{summary:'The chair stays here'}]});
  assert.deepEqual(declined.choices[0].roomIds,['studio']);
  assert.deepEqual(declined.choices[0].objectIds,['chair']);
});

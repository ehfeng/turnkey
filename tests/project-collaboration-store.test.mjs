import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createProjectStore } from '../server/project-store.mjs';

const actor = {id:'editor-one'}, peer = {id:'editor-two'};
const geometryRevision = 'a'.repeat(40);
const chair = id => ({id,roomId:'study',assetRevision:'oak',xMm:0,yMm:0,zMm:0,yawDeg:0});
function fixture(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const sql = {exec:(query,...args)=>db.prepare(query).all(...args)};
  const transaction = fn => {
    db.exec('BEGIN IMMEDIATE');
    try {const result=fn();db.exec('COMMIT');return result;}
    catch (error) {db.exec('ROLLBACK');throw error;}
  };
  const store = createProjectStore({projectId:'fixture',sql,transaction,...options});
  const state = {repository:{commit:geometryRevision},viewer:{version:1},boards:{pins:[],memberships:[]},
    design:{schemaVersion:1,geometryRevision,instances:[chair('a'),chair('b')]}};
  const input = {actor,operationId:'init',state};
  const root = store.initializeProject(input).revisionId;
  function write(id,edits, extra = {}) {
    return store.applyEdits({actor,branch:'main',baseRevisionId:root,operationId:id,edits,...extra});
  }
  return {db,store,root,input,write};
}
const move = (id, xMm) => ({type:'move_furniture',id,pose:{xMm}});
const hasCode = code => error => error.code === code;

test('initialization, naming an exact checkpoint and restoration leave all retained revisions readable', t=>{
  const {store,input,root,write} = fixture(t);
  assert.equal(store.initializeProject(input).revisionId,root);
  assert.throws(()=>store.initializeProject({...input,operationId:'duplicate'}),hasCode('project_initialized'));
  const seen = store.branchSnapshot({branch:'main'});
  const edited = write('move',[move('a',50)]);
  const renamed = {actor,operationId:'name',revisionId:seen.revisionId,name:'Before moving chair'};
  const checkpoint = store.createCheckpoint(renamed);
  assert.equal(checkpoint.revisionId,root);
  assert.equal(store.branchSnapshot({branch:'main'}).revisionId,edited.revisionId);
  assert.deepEqual(store.createCheckpoint(renamed),checkpoint);
  assert.deepEqual(store.getCheckpoint(checkpoint.id),checkpoint);
  assert.deepEqual(store.listCheckpoints(),[checkpoint]);
  assert.throws(()=>store.createCheckpoint({...renamed,actor:peer}),hasCode('operation_reused'));
  assert.equal(store.events().events.filter(e=>e.type==='checkpoint.created').length,1);
  store.createBranch({actor,operationId:'alt',name:'alternative',fromRevisionId:checkpoint.revisionId});
  const revert = store.revert({branch:'main',actor,operationId:'restore',expectedHeadRevisionId:edited.revisionId,revisionId:checkpoint.revisionId});
  assert.deepEqual(store.getRevision(revert.revisionId).parentRevisionIds,[edited.revisionId]);
  assert.equal(store.getRevision(root).state.design.instances[0].xMm,0);
  assert.equal(store.getRevision(edited.revisionId).state.design.instances[0].xMm,50);
  assert.deepEqual(store.branchChanges({branch:'main',cursor:seen.cursor}).changes.map(c=>c.operationId),['move','restore']);
});

test('typed edits rebase onto the current head, reject divergent ancestry and validate all or none', t=>{
  const {store,root,write} = fixture(t);
  const first = write('one',[move('a',10)],{actor:peer});
  const second = write('two',[move('b',20)]);
  assert.deepEqual(store.getRevision(second.revisionId).parentRevisionIds,[first.revisionId]);
  assert.deepEqual(store.getRevision(second.revisionId).state.design.instances.map(row=>row.xMm),[10,20]);
  assert.deepEqual(write('two',[move('b',20)]),second);
  assert.throws(()=>write('explicit-old-value',[move('a',0)]),hasCode('edit_conflict'));
  assert.throws(()=>write('conflict',[move('a',55)]),error=>error.code==='edit_conflict'&&error.details.conflicts[0].id==='/design/instances/@a/xMm');
  store.createBranch({actor,operationId:'alt',name:'alt',fromRevisionId:root});
  const alternative = write('alt-move',[move('a',40)],{branch:'alt'});
  assert.throws(()=>write('diverged',[move('b',30)],{baseRevisionId:alternative.revisionId}),hasCode('edit_conflict'));
  const snapshot = store.branchSnapshot({branch:'main'});
  assert.throws(()=>write('invalid',[move('b',25),{type:'anything'}],{baseRevisionId:snapshot.revisionId}),hasCode('unsupported_edit'));
  assert.equal(store.branchSnapshot({branch:'main'}).cursor,snapshot.cursor);
  assert.throws(()=>store.receipt('invalid'),hasCode('not_found'));
});

test('an overridden furniture handler keeps its own snapshot in a mixed batch',t=>{
  let intermediate;
  const {store,write,root}=fixture(t,{editTypes:{move_furniture:{
    apply(state,edit) {
      state.viewer.version++;
      state.design.instances[0].xMm=edit.pose.xMm;
      intermediate=state;
      return [edit.id];
    }
  }}});
  const edits=[move('a',125),{type:'remove_furniture',id:'b'}];
  const result=write('custom',edits);
  const saved=store.getRevision(result.revisionId).state;
  assert.equal(intermediate.design.instances.length,2);
  assert.equal(saved.design.instances.length,1);
  assert.equal(saved.viewer.version,2);
  assert.equal(store.getRevision(root).state.viewer.version,1);
});

test('a built-in batch applies in order on a private copy and rolls back late failures',t=>{
  const {store,write,root}=fixture(t);
  const edits=[{type:'place_furniture',instance:chair('c')},move('c',150),move('a',50)];
  assert.throws(()=>write('move-many',[...edits,move('absent',10)]),hasCode('unknown_instance'));
  assert.equal(store.branchSnapshot({branch:'main'}).revisionId,root);
  const result=write('move-many',edits);
  assert.deepEqual(result.affectedObjectIds,['c','a']);
  assert.deepEqual(store.getRevision(root).state.design.instances,[chair('a'),chair('b')]);
  assert.deepEqual(store.getRevision(result.revisionId).state.design.instances.map(row=>row.xMm),[50,0,150]);
  assert.equal(edits[0].instance.xMm,0);
});

test('offline causal chains include acknowledged local changes and exclude unseen peer changes', t=>{
  const {store,root,write} = fixture(t);
  write('peer',[move('a',50)],{actor:peer});
  write('place',[{type:'place_furniture',instance:chair('c')}]);
  write('move-local',[move('c',20)],{dependsOnOperationIds:['place']});
  const result = write('rotate',[{type:'move_furniture',id:'c',pose:{yawDeg:60}}],{dependsOnOperationIds:['move-local']});
  const continued=write('observed-dependency',[move('c',22)],{baseRevisionId:result.revisionId,dependsOnOperationIds:['move-local']});
  assert.equal(store.getRevision(continued.revisionId).state.design.instances.at(-1).xMm,22);
  assert.deepEqual(store.getRevision(result.revisionId).state.design.instances.at(-1),{...chair('c'),xMm:20,yawDeg:60});
  assert.throws(()=>write('touch-peer',[move('a',90)],{dependsOnOperationIds:['place']}),hasCode('edit_conflict'));
  assert.throws(()=>write('unknown',[move('c',30)],{dependsOnOperationIds:['missing']}),hasCode('edit_conflict'));
  assert.throws(()=>write('wrong-actor',[move('a',90)],{dependsOnOperationIds:['peer']}),hasCode('edit_conflict'));
  write('remove-c',[{type:'remove_furniture',id:'c'}],{baseRevisionId:continued.revisionId,actor:peer});
  assert.throws(()=>write('touch-c',[move('c',30)],{dependsOnOperationIds:['move-local']}),hasCode('edit_conflict'));
  assert.equal(store.getRevision(root).state.design.instances.length,2);
});

test('sync exposes strictly contiguous branch-local entries, pagination, receipts and cursor expiry', async t=>{
  const wakes=[];
  const {store,root,write} = fixture(t,{changeRetention:2,onBranchAdvance:change=>wakes.push(change)});
  const snapshot = store.branchSnapshot({branch:'main'});
  store.createBranch({actor,operationId:'fork',name:'side',fromRevisionId:root});
  assert.throws(()=>store.branchChanges({branch:'side',cursor:snapshot.cursor}),hasCode('invalid_cursor'));
  const first = write('one',[move('a',5)]);
  const page = store.branchChanges({branch:'main',cursor:snapshot.cursor,limit:1});
  assert.equal(page.changes[0].previousRevisionId,root);
  assert.equal(page.changes[0].revisionId,first.revisionId);
  const second = write('two',[move('b',10)]);
  const third = write('three',[move('a',23)],{baseRevisionId:second.revisionId});
  write('three',[move('a',23)],{baseRevisionId:second.revisionId});
  assert.throws(()=>store.branchChanges({branch:'main',cursor:snapshot.cursor}),hasCode('cursor_expired'));
  const resumed = store.branchChanges({branch:'main',cursor:page.nextCursor,limit:1});
  assert.equal(resumed.hasMore,true);
  const last = store.branchChanges({branch:'main',cursor:resumed.nextCursor});
  assert.deepEqual(last.changes.map(c=>c.revisionId),[third.revisionId]);
  assert.equal(last.hasMore,false);
  assert.equal(last.nextCursor,store.branchSnapshot({branch:'main'}).cursor);
  await Promise.resolve();
  assert.deepEqual(wakes.map(w=>w.revisionId),[root,first.revisionId,second.revisionId,third.revisionId]);
});

test('a commit from a pre-sync database shares a consistent checkpoint with the next edit',t=>{
  const {store,db,write,root} = fixture(t);
  db.exec('DELETE FROM project_branch_changes');
  const before = store.branchSnapshot({branch:'main'});
  write('one',[move('a',33)]);
  const page = store.branchChanges({branch:'main',cursor:before.cursor});
  assert.equal(page.changes[0].previousRevisionId,root);
});

test('board operations use stable retries, no-op receipts and protect overlapping changes', t=>{
  const {store,root} = fixture(t);
  const update = (op,field,value,extra={}) => store.updateBoards({actor,branch:'main',baseRevisionId:root,operationId:op,tool:'edit-board',arguments:{field,value},...extra},state=>{
    state.boards[field]=value;
    return {result:{value},affectedObjectIds:[]};
  });
  const first = update('color','color','blue'), next = update('title','title','Office');
  assert.equal(update('title','title','Office').revisionId,next.revisionId);
  assert.equal(store.getRevision(next.revisionId).state.boards.color,'blue');
  const noop = update('noop','color','blue');
  assert.equal(noop.revisionId,next.revisionId);
  assert.deepEqual(store.receipt('noop'),noop);
  assert.throws(()=>update('other','color','red'),hasCode('edit_conflict'));
  assert.equal(store.getRevision(first.revisionId).state.boards.title,undefined);
});

test('failed publication leaves no sync entry, revision, event or receipt',t=>{
  const {store,db,root,write} = fixture(t);
  const before = store.branchSnapshot({branch:'main'}), count = store.events().events.length;
  db.exec("CREATE TRIGGER reject_sync BEFORE INSERT ON project_branch_changes BEGIN SELECT RAISE(ABORT, 'fault'); END");
  assert.throws(()=>write('failed',[move('a',10)]),/fault/);
  assert.deepEqual(store.branchSnapshot({branch:'main'}),before);
  assert.equal(store.events().events.length,count);
  assert.throws(()=>store.receipt('failed'),hasCode('not_found'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_revisions').get().n,1);
  assert.equal(before.revisionId,root);
});

test('semantic comparison groups changed fields by stable object and room, including multi-room pins',t=>{
  const {store,root} = fixture(t);
  const state = store.getRevision(root).state;
  state.boards.pins.push({id:'faucet/1',title:'Brass faucet'});
  state.boards.memberships.push({id:'ref',roomId:'bathroom',pinId:'faucet/1'},{id:'ref2',roomId:'kitchen',pinId:'faucet/1'});
  state.design.instances[0].xMm=12;
  state.design.instances[0].yawDeg=30;
  const result=store.commit({actor,branch:'main',expectedHeadRevisionId:root,operationId:'place',state});
  const {groups,changes}=store.compare({from:root,to:result.revisionId});
  assert.deepEqual(groups.find(g=>g.objectId==='faucet/1').roomIds,['bathroom','kitchen']);
  assert.equal(groups.find(g=>g.objectId==='faucet/1').summary,'Added pin Brass faucet');
  assert.equal(groups.find(g=>g.objectId==='a').changes.length,2);
  assert.deepEqual(groups.find(g=>g.objectId==='a').roomIds,['study']);
  assert(changes.some(change=>change.path==='/boards/pins/@faucet~11'));
  assert(store.getRevision(result.revisionId).affectedObjectIds.includes('faucet/1'));
  const event=store.events().events.at(-1);
  assert.deepEqual(event.roomIds,['bathroom','kitchen','study']);
  assert(event.affectedObjectIds.includes('faucet/1'));
});

test('legacy board shapes remain readable and writable through the historical project API',t=>{
  const {store,root} = fixture(t);
  const state = store.getRevision(root).state;
  state.boards.memberships = {legacyVersion:1};
  const old = store.commit({actor,branch:'main',expectedHeadRevisionId:root,operationId:'legacy-boards',state});
  state.boards.memberships = [null,{pinId:'not-assigned'}];
  const next = store.commit({actor,branch:'main',expectedHeadRevisionId:old.revisionId,operationId:'update-legacy',state});
  assert.deepEqual(store.getRevision(old.revisionId).state.boards.memberships,{legacyVersion:1});
  const {groups} = store.compare({from:old.revisionId,to:next.revisionId});
  assert(groups.some(group=>group.path==='/boards/memberships'));
});

test('mixed revisions retain typed object IDs and only add rooms with changed build fingerprints',t=>{
  const {store,root}=fixture(t,{validateState:()=>true});
  const state=store.getRevision(root).state;
  state.source={commit:'a'.repeat(40),build:{roomFingerprints:{study:'one',hall:'two',studio:'three'}}};
  const initial=store.commit({actor,branch:'main',expectedHeadRevisionId:root,operationId:'attach',state,
    intent:'Attach the built rooms',summaries:['study','hall','studio',null].map(roomId=>({roomId,text:'Initial build.'}))});
  state.design.instances[0].xMm=200;
  state.source.commit='b'.repeat(40);
  state.source.build.roomFingerprints.hall='four';
  const changed=store.commit({actor,branch:'main',expectedHeadRevisionId:initial.revisionId,operationId:'mixed',state,
    intent:'Improve circulation',summaries:[{roomId:'study',text:'Moved chair.'},{roomId:'hall',text:'Widened aisle.'}]});
  assert.deepEqual(store.getRevision(changed.revisionId).affectedObjectIds,['a','hall']);
  assert.deepEqual(store.events().events.at(-1).roomIds,['hall','study']);
});

test('a completed job creates its proposal, receipt and event atomically at the exact source revision',t=>{
  const {store,root,write} = fixture(t);
  const input={actor,branch:'main',expectedHeadRevisionId:root,proposalBranch:'study-option',operationId:'job-completion',
    jobId:'job-1',roomId:'study',originEventId:'event-1',edits:[move('a',88)]};
  assert.throws(()=>store.createProposal({...input,edits:[move('unknown',5)]}),hasCode('unknown_instance'));
  assert.equal(store.listBranches().length,1);
  assert.throws(()=>store.receipt(input.operationId),hasCode('not_found'));
  const result=store.createProposal(input);
  const revision=store.getRevision(result.revisionId);
  assert.equal(revision.state.design.instances[0].xMm,88);
  assert.equal(revision.jobId,'job-1');
  assert.deepEqual(revision.parentRevisionIds,[root]);
  assert.equal(store.branchSnapshot({branch:'main'}).revisionId,root);
  write('advance',[move('b',10)]);
  assert.deepEqual(store.createProposal(input),result);
  const events=store.events().events.filter(event=>event.operationId===input.operationId);
  assert.deepEqual(events.map(e=>e.type),['branch.created','model.proposal_created']);
  assert.equal(events[1].originEventId,'event-1');
  assert.deepEqual(events[1].roomIds,['study']);
  assert.throws(()=>store.createProposal({...input,proposalBranch:'stale',operationId:'new'}),hasCode('branch_conflict'));
  assert.equal(store.listBranches().length,2);
});

test('catch-up optionally returns exact changed values and metadata without resending untouched components',t=>{
  const {store,root,write} = fixture(t);
  const before = store.branchSnapshot({branch:'main'});
  const added=write('add',[{type:'place_furniture',instance:chair('new/id')}]);
  write('move',[move('new/id',123)],{baseRevisionId:added.revisionId});
  const standard=store.branchChanges({branch:'main',cursor:before.cursor});
  assert(standard.changes.every(entry=>!Object.hasOwn(entry,'patch')));
  const detail=store.branchChanges({branch:'main',cursor:before.cursor,includePatch:true});
  const [add,moveEntry]=detail.changes;
  assert.equal(add.patch.revision.id,added.revisionId);
  assert.equal(add.patch.revision.state,undefined);
  assert.deepEqual(add.patch.changes,store.compare({from:root,to:added.revisionId}).changes);
  assert.deepEqual(moveEntry.patch.changes,[{path:'/design/instances/@new~1id/xMm',before:0,after:123,present:{before:true,after:true}}]);
  assert.equal(detail.nextCursor,standard.nextCursor);
});

test('window edits honor their wall dependency and validate the complete multi-edit batch',t=>{
  const {store,root} = fixture(t);
  const state = store.getRevision(root).state;
  state.model = {schemaVersion:1,levels:[{id:'lower',name:'Lower',elevationMm:0}],
    rooms:[{id:'study',name:'Study',levelId:'lower',polygonMm:[[0,0],[3000,0],[3000,3000],[0,3000]]}],
    walls:[{id:'south',roomIds:['study'],startMm:[0,0],endMm:[3000,0],heightMm:2400,thicknessMm:100}],
    openings:[{id:'door',kind:'door',wallId:'south',offsetMm:2100,widthMm:800,sillMm:0,heightMm:2000}]};
  const base = store.commit({actor,branch:'main',expectedHeadRevisionId:root,operationId:'install-model',state});
  const remoteState = store.getRevision(base.revisionId).state;
  remoteState.viewer.version=2;
  store.commit({actor:peer,branch:'main',expectedHeadRevisionId:base.revisionId,operationId:'viewer',state:remoteState});
  const apply = (id,edits,baseRevisionId=base.revisionId) => store.applyEdits({actor,operationId:id,branch:'main',baseRevisionId,edits});
  const batch=apply('resize',[
    {type:'resize_wall',id:'south',endMm:[2000,0]},
    {type:'edit_opening',id:'door',offsetMm:1000},
  ]);
  assert.equal(store.getRevision(batch.revisionId).state.viewer.version,2);
  apply('delete-wall',[{type:'remove_wall',id:'south'}],batch.revisionId);
  assert.throws(()=>apply('delayed-window',[{type:'add_window',id:'new-window',wallId:'south',offsetMm:200,widthMm:300,heightMm:600,sillMm:800}],batch.revisionId),
    error=>error.code==='edit_conflict' && error.details.conflicts[0].kind==='dependency');
  assert.throws(()=>store.receipt('delayed-window'),hasCode('not_found'));
});

test('replaying a batch from an older invalid base cannot undo a repair on the head',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const store=createProjectStore({projectId:'repaired',transaction:fn=>fn(),sql:{exec:(query,...args)=>db.prepare(query).all(...args)}});
  const state={viewer:{version:1},boards:{pins:[],memberships:[]},design:{schemaVersion:1,geometryRevision:'survey',instances:[]},
    model:{schemaVersion:1,levels:[{id:'ground',name:'Ground',elevationMm:0}],
      rooms:[{id:'study',name:'Study',levelId:'ground',polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}],
      walls:[{id:'north',roomIds:['study'],startMm:[0,0],endMm:[4000,0],heightMm:2500,thicknessMm:100}],
      openings:[{id:'window',wallId:'north',kind:'window',offsetMm:500,widthMm:800,heightMm:1000,sillMm:900}]}};
  const base=store.initializeProject({actor,operationId:'init',state}).revisionId;
  // This revision was accepted before openings had to fit their wall.
  const component=db.prepare("SELECT id,content FROM project_components WHERE kind='model'").get();
  const legacy=JSON.parse(component.content);
  legacy.walls[0].heightMm=1000;
  db.prepare('UPDATE project_components SET content=? WHERE id=?').run(JSON.stringify(legacy),component.id);
  const resize=heightMm=>({type:'resize_wall',id:'north',heightMm});
  const edit=(operationId,edits)=>store.applyEdits({actor,branch:'main',baseRevisionId:base,operationId,edits});
  const {revisionId}=edit('repair',[resize(2500)]);
  const record={id:'width',classification:'measured',normalizedMm:4000};
  assert.throws(()=>edit('replay',[resize(2500),resize(1000),{type:'add_measurement',record}]),
    error=>error.code==='invalid_model' && error.details.kind==='opening_bounds');
  assert.equal(store.branchSnapshot({branch:'main'}).revisionId,revisionId);
});

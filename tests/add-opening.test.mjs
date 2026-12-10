import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectService} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {createSourceWorkingCopies} from '../server/source-working-copies.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const projectId = 'glassworks';
const door = {id:'shop-entry',wallId:'workshop-wall-0',offsetMm:300,widthMm:900,sillMm:0,heightMm:2000,kind:'door'};

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const storage = nodeDesignStorage(db);
  const store = createProjectStore({projectId,...storage});
  const {state} = setupArguments('plan',{roomId:'workshop',levelId:'mezzanine'});
  const base = store.initializeProject({actor:'editor',operationId:'setup',state:{...state,boards:{},viewer:{}}}).revisionId;
  const sourceAuthoring = createSourceWorkingCopies({store,...storage,
    repository:{id:'models',initialCommit:'a'.repeat(40)},build:() => assert.fail('Editing a draft should not start a build')});
  const service = createProjectService({store,authorize:() => ({actor:'editor'}),sourceAuthoring});
  async function call(name,args) {
    const request = new Request('https://glassworks.example/api/mcp',{method:'POST',
      headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:{projectId,...args}}})});
    const {result} = await (await handleProjectMcpRequest(request,service)).json();
    if (result.isError) throw Object.assign(new Error(result.structuredContent.error.message),result.structuredContent.error);
    return result.structuredContent;
  }
  return {store,base,call};
}

test('MCP adds doors, supports retries and protects the observed wall frame',async t => {
  const {store,base,call} = fixture(t);
  const args = {branch:'main',baseRevisionId:base,operationId:'door',...door};
  await assert.rejects(call('add_opening',{...args,kind:'arch'}),{code:'invalid_arguments'});
  await assert.rejects(call('add_window',args),{code:'invalid_arguments'});
  const receipt = await call('add_opening',args);
  assert.deepEqual(await call('add_opening',args),receipt);
  assert.deepEqual(new Set(receipt.affectedObjectIds),new Set([door.id,door.wallId]));
  assert.deepEqual(store.getRevision(receipt.revisionId).state.model.openings,[door]);

  const saved = {branch:'main',baseRevisionId:receipt.revisionId};
  const pane = {id:'clerestory',wallId:door.wallId,offsetMm:1800,widthMm:700,heightMm:850,sillMm:850};
  await assert.rejects(call('apply_project_edits',{...saved,operationId:'overlap',
    edits:[{type:'add_window',...pane},{type:'add_opening',...door,id:'colliding'}]}),
    error => error.details.kind === 'opening_overlap');
  assert.equal(store.listBranches()[0].headRevisionId,receipt.revisionId);
  const shorter = await call('resize_wall',{...saved,operationId:'resize',id:door.wallId,endMm:[3300,0]});
  await assert.rejects(call('add_opening',{...saved,operationId:'stale',...pane,kind:'window'}),
    error => error.code === 'edit_conflict' && error.details.conflicts[0].kind === 'dependency');
  const added = await call('add_window',{...saved,baseRevisionId:shorter.revisionId,operationId:'window',...pane});
  assert.ok(store.getRevision(added.revisionId).state.model.openings.some(o => o.id === pane.id && o.kind === 'window'));
});

test('draft model edits create both kinds of opening at the specified working version',async t => {
  const {store,base,call} = fixture(t);
  const {workingCopyId,draftVersion} = await call('open_working_copy',{branch:'main',fromRevisionId:base,operationId:'open'});
  const edit = {workingCopyId,expectedDraftVersion:draftVersion,operationId:'draft-edits'};
  const pane = {...door,id:'gallery-glass',kind:'window',offsetMm:1900,heightMm:800,sillMm:1100};
  await assert.rejects(call('edit_working_model',{...edit,edits:[{type:'add_opening',...door,kind:'arch'}]}),{code:'invalid_model'});
  const next = await call('edit_working_model',{...edit,edits:[{type:'add_opening',...door},{type:'add_opening',...pane}]});
  const read = version => call('read_working_input',{workingCopyId,draftVersion:version,component:'model',group:'openings'});
  assert.deepEqual((await read(next.draftVersion)).value,[door,pane]);
  assert.deepEqual((await read(draftVersion)).value,[]);
  assert.deepEqual(store.getRevision(base).state.model.openings,[]);
});

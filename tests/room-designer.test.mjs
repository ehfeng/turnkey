import assert from 'node:assert/strict';
import test from 'node:test';
import {createRoomDesigner} from '../lib/room-designer.mjs';
import {applyModelOperations} from '../shared/project-model.mjs';
import {createConversationSeed, journeys} from './benchmarks/room-agent/conversations.mjs';
import {openFixture} from './benchmarks/room-agent/fixture.mjs';

const contextTool = 'get_room_edit_context';
const revisionTool = 'get_project_revision';
const previewTool = 'evaluate_project_edits';
const saveTool = 'apply_project_edits';
const paint = {paint:{wall:'breezeway-wall-0', finish:'sage'}};
const insert = {insert:{widest:'Oak side table', after:'sofa', gapMm:100, before:'bookcase', minEndGapMm:150}};
const replace = {run:{replace:['old-left','old-right'], units:['drawer-45','drawer-75']}};
const build = {run:{after:'dishwasher', gapMm:25, until:'pantry', endGapMm:50, units:['base-60','drawer-75','base-60']}};

function fixture(t, {roomId = journeys[0].roomId, setup, intercept} = {}) {
  const env = openFixture(':memory:', 'oak', state => {
    Object.assign(state, createConversationSeed());
    setup?.(state);
  });
  t.after(() => env.db.close());
  const editor = {actor:'owner', canEdit:true, projectId:env.projectId, branch:'main', roomId,
    live:true, accessVersion:'access-1', decisionVersion:'decision-1'};
  const calls = [];
  const designer = createRoomDesigner(async (name, args) => {
    calls.push({name, args:structuredClone(args)});
    assert.equal(args.projectId, env.projectId);
    const response = await env.call(name, args);
    return intercept ? intercept(name, response, editor) : response;
  }, () => ({revisionId:env.head(), ...editor}));
  return {designer, editor, env, calls, names:() => calls.map(call => call.name)};
}

async function conversationStep(designer, env, scenario, options, proposal) {
  const before = env.state(), base = env.head();
  const turn = await designer.prepare(options);
  assert.equal(turn.packet.canSave, options?.operationId !== undefined);
  if (options?.operationId) assert.ok(!JSON.stringify(turn.packet).includes(options.operationId));
  const output = await turn.submit(proposal);
  assert.equal(output.receipt.mode, scenario.mode);
  assert.equal(output.revisionId, env.head());
  if (scenario.mode === 'preview') {
    assert.equal(env.head(), base);
    assert.deepEqual(env.state(), before);
    scenario.check(before, applyModelOperations(before, output.edits));
  } else if (scenario.mode === 'saved') {
    assert.notEqual(env.head(), base);
    assert.deepEqual(env.revision().parentRevisionIds, [base]);
    scenario.check(before, env.state());
  } else {
    assert.equal(env.head(), base);
    assert.deepEqual(output.edits, []);
    assert.deepEqual(output.receipt.changes, []);
    scenario.check(before, env.state());
  }
  return {turn, output};
}

test('previews paint and persists exactly that edit after explicit approval', async t => {
  const {designer,env,calls} = fixture(t);
  const {steps} = journeys[0];
  const preview = await conversationStep(designer, env, steps[0], {}, {preview:paint});
  assert.equal(preview.turn.packet.pending, false);
  assert.match(preview.turn.packet.instructions, /approve/);
  assert.deepEqual(preview.output.receipt.changes, [{wall:'breezeway-wall-0', finish:'sage', color:'#92a88c'}]);
  const approved = await conversationStep(designer, env, steps[1],
    {operationId:'approved-sage-preview', previous:preview.turn}, {accept:true});
  assert.equal(approved.turn.packet.pending, true);
  assert.deepEqual(approved.turn.packet.last, preview.output.receipt);
  assert.deepEqual(approved.output.edits, preview.output.edits);
  assert.deepEqual(calls.find(call => call.name === saveTool).args.edits, preview.output.edits);
  await assert.rejects(approved.turn.submit({accept:true}), /already submitted|changed/);
});

test('inserts the widest table, blocks a nudge below the minimum, and then saves the smaller nudge', async t => {
  const {designer,env,calls} = fixture(t, {roomId:journeys[1].roomId});
  const {steps} = journeys[1];
  const added = await conversationStep(designer, env, steps[0], {operationId:'save-fitted-table'}, {save:insert});
  const [table] = added.output.receipt.changes;
  assert.equal(table.asset, 'meadow');
  assert.equal(table.widthMm, 600);
  const gaps = [{a:'sofa',b:table.id,min:150},{a:table.id,b:'bookcase',min:150}];
  const requiredGaps = gaps.map(({a,b,min}) => ({instanceIds:[a,b],minimumMm:min}));
  const nudge = mm => ({do:[{move:table.id,to:'bookcase',mm}],gaps});
  const blocked = await conversationStep(designer, env, steps[1],
    {operationId:'save-100mm-nudge', previous:added.turn, requiredGaps}, {save:nudge(100)});
  assert.deepEqual(blocked.output.receipt.gaps.map(gap => gap.distanceMm), [200,100]);
  const corrected = await conversationStep(designer, env, steps[2],
    {operationId:'save-50mm-nudge', previous:blocked.turn, requiredGaps}, {save:nudge(50)});
  assert.deepEqual(corrected.turn.packet.last, blocked.output.receipt);
  assert.deepEqual(corrected.output.receipt.gaps.map(gap => gap.distanceMm), [150,150]);
  const writes = calls.filter(call => call.name === 'apply_room_edit');
  assert.deepEqual(writes.map(call => call.args.actions[0].distanceMm), [100,50]);
  assert.ok(writes.every(call => call.args.clearances.every(gap => gap.minimumMm === 150)));
});

test('preserves the approved cabinet replacement IDs when adding a second measured run', async t => {
  const {designer,env} = fixture(t, {roomId:journeys[2].roomId});
  const {steps} = journeys[2];
  const preview = await conversationStep(designer, env, steps[0], {}, {preview:replace});
  const approved = await conversationStep(designer, env, steps[1], {
    operationId:'approve-cabinet-replacement', previous:preview.turn,
  }, {accept:true});
  assert.deepEqual(approved.output.edits, preview.output.edits);
  const added = await conversationStep(designer, env, steps[2],
    {operationId:'build-cabinet-run', previous:approved.turn}, {save:build});
  const ids = edits => edits.filter(edit => edit.type === 'place_furniture').map(edit => edit.instance.id);
  assert.deepEqual(ids(added.output.edits).filter(id => ids(approved.output.edits).includes(id)), []);
});

test('requires write intent and a matching pending preview before any save', async t => {
  const {designer,env,names} = fixture(t);
  const base = env.head();
  const view = await designer.prepare();
  await assert.rejects(view.submit({save:paint}), /preview only/);
  const write = {operationId:'test-unapproved-write'};
  for (const malformed of [null, {preview:paint, save:paint}, {accept:false}, {accept:true, save:paint},
    {save:{paint:{wall:'galley-wall-0',finish:'sage'}}}, {save:{paint:{wall:'breezeway-wall-0',finish:null}}},
    {save:{paint:{wall:'breezeway-wall-0',finish:'linen'}}}, {save:{paint:{...paint.paint,roomId:'den'}}},
  ]) {
    const turn = await designer.prepare(write);
    await assert.rejects(turn.submit(malformed));
  }
  const turn = await designer.prepare(write);
  await assert.rejects(turn.submit({accept:true}), /No unchanged preview/);
  assert.deepEqual(await turn.submit({ask:'Which finish should I use?'}), {
    receipt:{mode:'question',question:'Which finish should I use?'},
  });
  assert.ok(names().every(name => name === contextTool || name === revisionTool));
  assert.equal(env.head(), base);
});

test('rejects superseded turns and an approval whose packet was changed', async t => {
  const {designer,env,names} = fixture(t);
  const base = env.head();
  const first = await designer.prepare();
  const newer = await designer.prepare();
  await assert.rejects(first.submit({preview:paint}), /changed/);
  await newer.submit({preview:paint});
  newer.packet.pending = true;
  const approval = await designer.prepare({operationId:'test-altered-preview',previous:newer});
  assert.equal(approval.packet.pending, false);
  await assert.rejects(approval.submit({accept:true}), /No unchanged preview/);
  assert.equal(env.head(), base);
  assert.deepEqual(names(), [contextTool,revisionTool,previewTool]);
});

test('rejects a changed decision version and a stale branch head before saving', async t => {
  const {designer,editor,env,names} = fixture(t);
  const base = env.head();
  const pending = await designer.prepare();
  await pending.submit({preview:paint});
  const approval = await designer.prepare({operationId:'test-stale-approval', previous:pending});
  editor.decisionVersion = 'decision-2';
  await assert.rejects(approval.submit({accept:true}), /changed/);
  const stale = await designer.prepare({operationId:'test-old-head'});
  editor.revisionId = base;
  await env.call(saveTool, {branch:'main', baseRevisionId:base, expectedHeadRevisionId:base,
    operationId:'outside-change', edits:[{type:'set_wall_finish',id:'breezeway-wall-1',finishId:'sage'}]});
  await assert.rejects(stale.submit({save:paint}), /head|changed|conflict/i);
  assert.equal(env.state().model.walls.find(wall => wall.id === 'breezeway-wall-0').finishId, 'linen');
  delete editor.revisionId;
  delete editor.accessVersion;
  await assert.rejects(designer.prepare(), /live access/);
  assert.ok(!names().includes(saveTool));
});

test('requires a pinned native context and rejects a mismatched MCP revision', async t => {
  let malformed = contextTool;
  const {designer,names} = fixture(t, {intercept(name,response) {
    if (name !== malformed) return response;
    if (name === contextTool) return {...response, room:{...response.room,id:'wrong-room'}};
    return {...response, id:'wrong-revision'};
  }});
  await assert.rejects(designer.prepare(), /complete pinned native room/);
  malformed = revisionTool;
  await assert.rejects(designer.prepare(), /complete pinned native room/);
  assert.deepEqual(names(), [contextTool,revisionTool,contextTool,revisionTool]);
});

test('rejects inconsistent context metadata before selecting any edit', async t => {
  for (const patch of [
    {units:'centimeters'}, {coordinates:{furniture:'level-local',polygonAndWalls:'level-local'}},
    {schemaVersion:2}, {omitted:{relatedDecisions:1}},
  ]) {
    await t.test(Object.keys(patch)[0], async tt => {
      const {designer,names} = fixture(tt, {intercept(name,response) {
        return name === contextTool ? {...response,...patch} : response;
      }});
      await assert.rejects(designer.prepare());
      assert.deepEqual(names(), [contextTool,revisionTool]);
    });
  }
});

test('previews and direct saves both block native spatial warnings', async t => {
  const {designer,env,names} = fixture(t, {
    roomId:journeys[1].roomId,
    setup(state) {
      state.model.constraints = [{id:'generous-passage', type:'minimum_clearance', priority:'preferred',
        instanceIds:['sofa','bookcase'], minimumMm:1000, source:'walkway preference'}];
    },
  });
  const before = env.state(), base = env.head();
  const preview = await designer.prepare();
  const viewed = await preview.submit({preview:insert});
  assert.equal(viewed.receipt.mode, 'blocked');
  assert.ok(viewed.result.warnings.some(warning => warning.kind === 'constraint_violation'));

  const direct = await designer.prepare({operationId:'test-warning-on-save'});
  const result = await direct.submit({save:insert});
  assert.equal(result.receipt.mode, 'blocked');
  assert.equal(env.head(), base);
  assert.deepEqual(env.state(), before);
  assert.equal(names().filter(name => name === previewTool).length, 2);
  assert.ok(!names().includes(saveTool));
});

test('rejects an incomplete successful evaluation and never dispatches its save', async t => {
  const {designer,env,names} = fixture(t, {intercept(name,response) {
    if (name !== previewTool) return response;
    const {projectId, branch, baseRevisionId, status} = response;
    assert.equal(status, 'pass');
    return {projectId, branch, baseRevisionId, status};
  }});
  const base = env.head();
  const direct = await designer.prepare({operationId:'test-incomplete-evaluation'});
  await assert.rejects(direct.submit({save:paint}));
  assert.deepEqual(names(), [contextTool,revisionTool,previewTool]);
  assert.equal(env.head(), base);
});

test('binds required clearance checks and rejects a mismatched clearance reply', async t => {
  const {designer,env,names} = fixture(t, {intercept(name,response) {
    if (name !== 'evaluate_room_edit') return response;
    assert.equal(response.status, 'pass');
    const [measured] = response.clearances;
    return {...response, clearances:[{...measured, instanceIds:[...measured.instanceIds].reverse()}]};
  }});
  const base = env.head();
  const minimumMm = 1200;
  const command = {do:[{move:'oak-bench',to:'elm-bench',mm:100}], gaps:[]};
  const requiredGaps = [{instanceIds:['oak-bench','elm-bench'],minimumMm}];
  const turn = await designer.prepare({requiredGaps});
  await assert.rejects(turn.submit({preview:command}), /required clearance/);
  assert.deepEqual(names(), [contextTool,revisionTool]);

  command.gaps = [{a:'oak-bench',b:'elm-bench',min:minimumMm}];
  await assert.rejects(turn.submit({preview:command}));
  assert.deepEqual(names(), [contextTool,revisionTool,'evaluate_room_edit']);
  assert.equal(env.head(), base);
});

test('checks live access again between a successful evaluation and typed save', async t => {
  const {designer,env,names} = fixture(t, {intercept(name,response,editor) {
    if (name === previewTool) {
      assert.equal(response.status, 'pass');
      editor.accessVersion = 'access-revoked';
    }
    return response;
  }});
  const base = env.head();
  const turn = await designer.prepare({operationId:'test-access-change-in-flight'});
  await assert.rejects(turn.submit({save:paint}), /changed/);
  assert.deepEqual(names(), [contextTool,revisionTool,previewTool]);
  assert.equal(env.head(), base);
});

test('keeps exposed packet facts independent of the pinned room state', async t => {
  const {designer,names} = fixture(t);
  const walls = 'walls:id,finish,start,end,openings';
  const first = await designer.prepare();
  const before = structuredClone(first.packet.current[walls]);
  const endpoint = first.packet.current[walls][0][2];
  Reflect.set(endpoint, '0', endpoint[0]+10);
  const second = await designer.prepare();
  assert.deepEqual(second.packet.current[walls], before);
  assert.deepEqual(names(), [contextTool,revisionTool]);
});

test('returning to a room does not revive an approval invalidated by a selection change', async t => {
  const {designer,editor,env,names} = fixture(t);
  const base = env.head();
  const view = await designer.prepare();
  await view.submit({preview:paint});
  const approval = await designer.prepare({operationId:'test-restored-room',previous:view});
  editor.roomId = journeys[1].roomId;
  await assert.rejects(approval.submit({accept:true}), /changed/);
  editor.roomId = journeys[0].roomId;
  await assert.rejects(approval.submit({accept:true}), /changed/);
  assert.ok(!names().includes(saveTool));
  assert.equal(env.head(), base);
});

test('approval cannot substitute another edit, including after the selection changes', async t => {
  const {designer,editor,env,names} = fixture(t);
  editor.wallId = paint.paint.wall;
  const paintTurn = await designer.prepare();
  assert.equal(paintTurn.packet.current.selectedWall, editor.wallId);
  const shown = await paintTurn.submit({preview:paint});
  const changed = {save:{paint:{wall:'breezeway-wall-1',finish:'sage'}}};
  const approval = await designer.prepare({previous:paintTurn,operationId:'bind-preview'});
  await assert.rejects(approval.submit(changed), /unchanged preview/);
  editor.wallId = changed.save.paint.wall;
  await assert.rejects(approval.submit({accept:true}), /changed/);
  await assert.rejects(designer.approve(paintTurn,'stale-preview'), /No unchanged preview/);
  assert.equal(env.head(),shown.revisionId);
  assert.ok(!names().includes(saveTool));
});

test('changing a preview replaces the candidate without changing the saved base', async t => {
  const {designer,env,names} = fixture(t);
  const original = env.state();
  const first = await designer.prepare();
  const walls = original.model.walls.filter(w => w.roomIds.includes(env.roomId)).map(w => w.id);
  const all = await first.submit({preview:{paint:{wall:walls,finish:'sage'}}});
  assert.equal(all.edits.length,3); // the fourth wall was already sage
  const second = await designer.prepare({previous:first});
  await second.submit({preview:paint});
  assert.deepEqual(env.state(),original);
  const approved = await designer.approve(second,'approve-latest');
  assert.equal(approved.receipt.mode,'saved');
  journeys[0].steps[1].check(original,env.state());
  assert.deepEqual(names(),[contextTool,revisionTool,previewTool,previewTool,saveTool]);
});

test('preloaded revisions must still match the active head and valid room context', async t => {
  const {env,editor} = fixture(t);
  const calls = [];
  let wrong = true;
  const host = createRoomDesigner((name,args) => {
    calls.push(name);
    return env.call(name,args);
  }, () => ({...editor,revisionId:env.head()}), {readRevision:({projectId,revisionId}) => {
    assert.equal(projectId,env.projectId);
    assert.equal(revisionId,env.head());
    return wrong ? {...env.revision(),id:'yesterday'} : env.revision();
  }});
  await assert.rejects(host.prepare(),/complete pinned/);
  wrong = false;
  await host.prepare();
  assert.deepEqual(calls,[contextTool,contextTool]);
});

test('an unverifiable successful save is reported for review without repeating the write', async t => {
  const {designer,env,names} = fixture(t,{intercept(name,response){
    return name === saveTool ? {...response,affectedObjectIds:['different-wall']} : response;
  }});
  const base = env.head();
  const turn = await designer.prepare({operationId:'bad-receipt'});
  await assert.rejects(turn.submit({save:paint}), e => e.operationId==='bad-receipt' && e.result.revisionId===env.head());
  await assert.rejects(turn.submit({save:paint}));
  assert.notEqual(env.head(),base);
  assert.equal(names().filter(name=>name===saveTool).length,1);
  assert.ok((await designer.prepare({previous:turn})).packet.current);
});

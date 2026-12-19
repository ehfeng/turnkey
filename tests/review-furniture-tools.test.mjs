import test from 'node:test';
import assert from 'node:assert/strict';
import {registerReviewFurnitureTools, validateReviewFurnitureEdits} from '../preview/review-furniture-tools.mjs';

const bench = {id:'entry-seat', roomId:'alcove', assetRevision:'bench-r3', xMm:700, yMm:600, zMm:10, yawDeg:0};
const move = xMm => ({type:'move', id:bench.id, pose:{xMm}});
const place = overrides => ({type:'place', instance:{...bench, id:'other-seat', xMm:2600, ...overrides}});
const remove = {type:'remove', id:bench.id};

function scene() {
  return {
    model:{
      schemaVersion:1, placementValidationVersion:1,
      levels:[{id:'pier', name:'Pier', elevationMm:200}],
      rooms:[
        {id:'alcove', name:'Alcove', levelId:'pier', originMm:[6000,-3000], yawDeg:90,
          polygonMm:[[6000,-3000],[6000,1000],[3000,1000],[3000,-3000]]},
        {id:'loft', name:'Loft', levelId:'pier', originMm:[7000,0],
          polygonMm:[[7000,0],[10000,0],[10000,3000],[7000,3000]]},
      ],
      walls:[{id:'back', roomIds:['loft'], startMm:[7000,0], endMm:[10000,0], thicknessMm:100, heightMm:2400}],
      openings:[],
    },
    catalog:{schemaVersion:1, assets:[
      {id:'bench-r3', name:'Bench', widthMm:600, depthMm:300, offsetMm:[0,150], source:'private-source',
        placementEnvelope:{support:'floor', minMm:[-300,0,-10], maxMm:[300,300,440]}},
      {id:'lamp-r1', name:'Lamp', widthMm:200, depthMm:160, offsetMm:[0,80],
        placementEnvelope:{support:'wall', minMm:[-100,0,-120], maxMm:[100,160,120]}},
    ]},
    design:{schemaVersion:1, geometryRevision:'pier-geometry', instances:[{...bench}]},
    records:{evidence:[{id:'private-note'}]},
  };
}

async function fixture() {
  const state = scene(), tools = new Map(), lifetime = new AbortController();
  const document = {modelContext:{
    registerTool(tool, {signal}) {
      tools.set(tool.name, tool);
      signal.addEventListener('abort', () => tools.delete(tool.name), {once:true});
    },
  }};
  const history = [], calls = [];
  const status = {roomId:'alcove', selectedId:bench.id, editable:true, busy:true};
  const read = () => ({
    ...status, revision:'live-' + calls.length, dirty:history.length > 0, canUndo:history.length > 0,
  });
  function apply(edits, {expectedRevision, signal, design}) {
    assert.equal(expectedRevision, read().revision);
    signal.throwIfAborted();
    calls.push(edits);
    history.push(state.design);
    state.design = design;
  }
  function undo({expectedRevision}) {
    assert.equal(expectedRevision, read().revision);
    calls.push('undo');
    state.design = history.pop();
  }
  await registerReviewFurnitureTools({document, state, revisionId:'base', branch:'loft-study',
    read, apply, undo, signal:lifetime.signal});
  status.busy = false;
  const call = (name, input = {}, options) => tools.get('turnkey_preview_' + name).execute(input, options);
  return {state, tools, status, call, calls, lifetime, apply};
}

test('the review registers only local state, batch and shared undo, with detached placement context', async () => {
  const {state, tools, call, lifetime} = await fixture();
  assert.deepEqual([...tools.keys()], ['turnkey_preview_state','turnkey_preview_apply','turnkey_preview_undo']);
  assert.deepEqual([...tools.values()].map(tool => tool.annotations.readOnlyHint), [true,false,false]);
  const snapshot = await call('state');
  assert.equal(snapshot.baseRevisionId, 'base');
  assert.equal(snapshot.branch, 'loft-study');
  assert.equal(snapshot.roomId, 'alcove');
  assert.equal(snapshot.selectedId, bench.id);
  assert.equal(snapshot.resources.rooms[0].yawDeg, 90);
  assert.deepEqual(snapshot.resources.rooms[0].polygonMm, state.model.rooms[0].polygonMm);
  assert.equal(snapshot.resources.assets[0].floorZMm, 10);
  assert.equal(snapshot.resources.assets[1].floorZMm, undefined);
  assert.deepEqual(snapshot.resources.assets[0].offsetMm, [0,150]);
  assert.equal(snapshot.capabilities.sharedUndo, true);
  assert.equal(snapshot.localOnly, true);
  assert.equal(snapshot.persisted, false);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-/);
  snapshot.resources.assets[0].offsetMm[0] = 90;
  snapshot.design.instances.length = 0;
  assert.equal(state.catalog.assets[0].offsetMm[0], 0);
  assert.equal(state.design.instances.length, 1);
  const callback = tools.get('turnkey_preview_apply').execute;
  lifetime.abort();
  assert.equal(tools.size, 0);
  await assert.rejects(callback({expectedRevision:snapshot.revision, operations:[move(800)]}), {code:'preview_tools_closed'});
});

test('state reports opt-in sharing and compact change identities without private edit data', async () => {
  const {call, status} = await fixture();
  status.sharing = true;
  status.undoSource = 'user';
  status.changes = [{type:'move_furniture', id:bench.id, pose:{xMm:700}}, {
    type:'place_furniture', instance:{...bench, id:'added', source:'private-source'},
  }];
  const snapshot = await call('state');
  assert.equal(snapshot.sharing, true);
  assert.equal(snapshot.localOnly, false);
  assert.equal(snapshot.persisted, false);
  assert.equal(snapshot.undoSource, 'user');
  assert.deepEqual(snapshot.changes, [{type:'move',id:bench.id},{type:'place',id:'added'}]);
});

test('agent placement metadata follows the same envelope fallback as plan rendering', async () => {
  const {state, call} = await fixture();
  state.catalog.assets.push({id:'bin', placementEnvelope:{support:'floor', minMm:[-70,0,0], maxMm:[230,400,550]}});
  const bin = (await call('state')).resources.assets.at(-1);
  assert.equal(bin.widthMm, 300);
  assert.equal(bin.depthMm, 400);
  assert.deepEqual(bin.offsetMm, [80,200]);
  assert.equal(bin.floorZMm, 0);
});

test('a batch across rooms is one history entry and uses the same revision stream as UI edits', async () => {
  const {call, calls, state, apply} = await fixture();
  const start = await call('state');
  const next = await call('apply', {expectedRevision:start.revision, operations:[
    move(1200), place({roomId:'loft', xMm:1500}), {type:'move', id:'other-seat', pose:{yawDeg:30}},
  ]});
  assert.equal(next.canUndo, true);
  assert.equal(next.dirty, true);
  assert.equal(next.design.instances[1].yawDeg, 30);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].map(edit => edit.type), ['move_furniture','place_furniture','move_furniture']);
  const gesture = [{type:'move_furniture', id:bench.id, pose:{xMm:1700}}];
  apply(gesture, {expectedRevision:next.revision, signal:new AbortController().signal,
    design:validateReviewFurnitureEdits(state, gesture)});
  const afterGesture = await call('state');
  assert.equal(afterGesture.design.instances[0].xMm, 1700);
  await assert.rejects(call('apply', {expectedRevision:next.revision, operations:[remove]}), {code:'stale_preview'});
  await assert.rejects(call('undo', {expectedRevision:next.revision}), {code:'stale_preview'});
  const undone = await call('undo', {expectedRevision:afterGesture.revision});
  assert.deepEqual(undone.design, next.design);
  assert.notEqual(undone.revision, next.revision);
  const clean = await call('undo', {expectedRevision:undone.revision});
  assert.deepEqual(clean.design, start.design);
  assert.equal(clean.canUndo, false);
  await assert.rejects(call('undo', {expectedRevision:clean.revision}), {code:'nothing_to_undo'});
  const removed = await call('apply', {expectedRevision:clean.revision, operations:[remove]});
  assert.deepEqual(removed.design.instances, []);
});

test('bad requests and invalid final poses never reach the editor, even after a valid first operation', async () => {
  const {call, calls} = await fixture();
  const start = await call('state'), expectedRevision = start.revision;
  const request = {expectedRevision, operations:[move(1000)]};
  for (const operations of [
    [], Array(101).fill(move(1000)), [move(NaN)], [{...move(800), script:'invalid'}],
    [{type:'move', id:bench.id, pose:{}}], [{type:'save'}], [{type:'remove', id:'absent'}],
    [place({source:'private'})], [place({id:bench.id})], [remove, place({id:bench.id})],
    [place({roomId:'absent'})], [place({assetRevision:'unknown'})],
    [move(1200), place({xMm:3750})], [place({zMm:40})], [place({xMm:750})],
    [place({roomId:'loft', assetRevision:'lamp-r1'})],
  ]) await assert.rejects(call('apply', {expectedRevision, operations}));
  await assert.rejects(call('state', {extra:1}), {code:'invalid_edit'});
  await assert.rejects(call('undo', request), {code:'invalid_edit'});
  await assert.rejects(call('apply', {...request, save:true}), {code:'invalid_edit'});
  await assert.rejects(call('apply', request, {signal:AbortSignal.abort()}), {code:'preview_cancelled'});
  assert.deepEqual(calls, []);
  assert.deepEqual(await call('state'), start);
});

test('a gesture allows settled reads only and a render blocks transitional reads and writes', async () => {
  const {call, calls, status} = await fixture();
  status.editable = false;
  const snapshot = await call('state');
  assert.deepEqual(snapshot.capabilities.operations, []);
  const request = {expectedRevision:snapshot.revision, operations:[move(800)]};
  await assert.rejects(call('apply', request), {code:'preview_read_only'});
  status.editable = true;
  status.busy = true;
  await assert.rejects(call('state'), {code:'preview_busy'});
  await assert.rejects(call('apply', request), {code:'preview_busy'});
  assert.deepEqual(calls, []);
});

test('the UI validator preserves wall support and rejects off-wall poses or structural edits', () => {
  const state = scene();
  const lamp = {id:'sconce', roomId:'loft', assetRevision:'lamp-r1', xMm:1000, yMm:50, zMm:1400,
    yawDeg:0, wallMount:{wallId:'back', side:'left'}};
  const design = validateReviewFurnitureEdits(state, [{type:'place_furniture', instance:lamp}]);
  assert.deepEqual(design.instances[1], lamp);
  assert.equal(state.design.instances.length, 1);
  assert.throws(() => validateReviewFurnitureEdits({...state, design}, [
    {type:'move_furniture', id:lamp.id, pose:{yMm:110}},
  ]), {code:'invalid_model'});
  assert.throws(() => validateReviewFurnitureEdits(state, [{type:'remove_wall', id:'back'}]),
    {code:'unsupported_operation'});
});

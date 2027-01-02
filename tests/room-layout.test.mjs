import assert from 'node:assert/strict';
import test from 'node:test';
import {planRoomLayout} from '../lib/room-layout.mjs';
import {applyModelOperations} from '../shared/project-model.mjs';

const roomId = 'workroom';
const levelId = 'garden';
const originMm = [7400,-1200];
const localPolygon = [[0,0],[5000,0],[5000,3000],[0,3000]];

function asset(id, name, widthMm, depthMm, heightMm) {
  return {id, name, widthMm, depthMm, heightMm, placementEnvelope:{
    support:'floor', minMm:[-widthMm/2,-depthMm/2,0], maxMm:[widthMm/2,depthMm/2,heightMm],
  }};
}

function item(id, assetRevision, xMm, yMm = 360) {
  return {id, assetRevision, roomId, xMm, yMm, zMm:0, yawDeg:0};
}

function fixture({rotate = false} = {}) {
  const polygonMm = localPolygon.map(([x,y]) => rotate ? [originMm[0]-y,originMm[1]+x] : [originMm[0]+x,originMm[1]+y]);
  const model = {
    schemaVersion:1, placementValidationVersion:1,
    levels:[{id:levelId, name:'Garden', elevationMm:-200}],
    rooms:[{id:roomId, name:'Workroom', levelId, originMm, yawDeg:rotate ? 90 : 0, polygonMm}],
    walls:polygonMm.map((startMm,i) => ({id:'workroom-'+i, roomIds:[roomId], startMm,
      endMm:polygonMm[(i+1)%4], heightMm:2800, thicknessMm:120})),
    openings:[],
  };
  return {
    model, records:{}, catalog:{assets:[
      asset('base', 'Base unit', 600, 600, 900),
      asset('wide-drawers', 'Wide drawers', 700, 600, 900),
      asset('narrow-drawers', 'Narrow drawers', 500, 600, 900),
      asset('tall', 'Pantry', 600, 600, 2200),
      asset('seat', 'Bench', 600, 800, 600),
      asset('rack', 'Shelving', 400, 450, 1400),
      asset('big-table', 'Ash table', 700, 450, 500),
      asset('mid-table', 'Ash table', 600, 400, 500),
      asset('small-table', 'Ash table', 450, 450, 500),
      asset('other-table', 'Birch table', 650, 450, 500),
      asset('basket', 'Basket', 150, 300, 300),
    ]},
    design:{schemaVersion:1, geometryRevision:'workroom-measured', instances:[
      item('existing-left','base',700), item('existing-right','base',1300),
      item('appliance','base',1950), item('pantry','tall',4500),
      item('bench','seat',1000,1500), item('shelf','rack',2400,1500),
    ]},
  };
}

const swap = {replace:['existing-left','existing-right'], units:[['lower','narrow-drawers'],['upper','wide-drawers']]};
const extend = {after:'appliance', until:'pantry', gapMm:25, endGapMm:25,
  units:[['left','base'],['middle','wide-drawers'],['right','base']]};
const insert = {id:'table', widest:'Ash table', after:'bench', before:'shelf', gapMm:100, minEndGapMm:150};
const issue = kind => error => error.details?.kind === kind;

test('replaces a contiguous run, preserving its outside edges and the unrelated instances', () => {
  const state = fixture({rotate:true});
  const original = structuredClone(state);
  const edits = planRoomLayout(state, roomId, {run:swap});
  assert.deepEqual(edits, [
    {type:'remove_furniture', id:'existing-left'},
    {type:'remove_furniture', id:'existing-right'},
    {type:'place_furniture', instance:item('lower','narrow-drawers',650)},
    {type:'place_furniture', instance:item('upper','wide-drawers',1250)},
  ]);
  assert.deepEqual(applyModelOperations(state, edits).design.instances, [
    ...state.design.instances.slice(2), item('lower','narrow-drawers',650), item('upper','wide-drawers',1250),
  ]);
  assert.deepEqual(state, original);
});

test('adds contiguous modules with exact end gaps and common depth and facing', () => {
  const state = fixture();
  const edits = planRoomLayout(state, roomId, {run:extend});
  assert.deepEqual(edits.map(ed => ed.instance), [
    item('left','base',2575), item('middle','wide-drawers',3225), item('right','base',3875),
  ]);
  for (const run of [{...extend, gapMm:24}, {...extend, endGapMm:26}]) {
    assert.throws(() => planRoomLayout(state, roomId, {run}), issue('layout_no_fit'));
  }
  const wrongDepth = {...extend, units:[['left','seat'],...extend.units.slice(1)]};
  assert.throws(() => planRoomLayout(state, roomId, {run:wrongDepth}), issue('unaligned_layout_unit'));
  const reverse = {...swap, replace:[...swap.replace].reverse()};
  assert.throws(() => planRoomLayout(state, roomId, {run:reverse}), issue('unaligned_layout_anchors'));
  state.design.instances.find(row => row.id === 'existing-right').xMm++;
  assert.throws(() => planRoomLayout(state, roomId, {run:swap}), issue('unaligned_layout_anchors'));
});

test('selects the widest fitting exact catalog name and honors a one-millimeter gap change', () => {
  const state = fixture();
  const pick = changes => planRoomLayout(state, roomId, {insert:{...insert, ...changes}})[0].instance;
  assert.deepEqual(pick(), item('table','mid-table',1700,1500));
  assert.deepEqual(pick({gapMm:50}), item('table','big-table',1700,1500));
  assert.equal(pick({gapMm:51}).assetRevision, 'mid-table');
  assert.equal(pick({minEndGapMm:201}).assetRevision, 'small-table');
  assert.throws(() => pick({minEndGapMm:651}), issue('layout_no_fit'));
  assert.throws(() => pick({widest:'Ash'}), issue('unknown_asset'));
  state.catalog.assets.push(asset('tied','Ash table',600,400,550));
  assert.throws(() => pick(), issue('ambiguous_layout_fit'));
});

test('rejects unsafe poses and incomplete measurements', () => {
  const state = fixture();
  state.design.instances.find(row => row.id === 'bench').yawDeg = 90;
  assert.throws(() => planRoomLayout(state, roomId, {insert}), issue('unsupported_layout_anchor'));
  state.design.instances.find(row => row.id === 'appliance').yawDeg = 90;
  assert.throws(() => planRoomLayout(state, roomId, {run:extend}), issue('unsupported_layout_anchor'));
  state.design.instances[0].supportInstanceId = 'bench';
  assert.throws(() => planRoomLayout(state, roomId, {run:swap}), issue('unsupported_layout_anchor'));
  delete state.design.instances[0].supportInstanceId;
  delete state.catalog.assets[0].placementEnvelope;
  assert.throws(() => planRoomLayout(state, roomId, {run:swap}), issue('unsupported_layout_geometry'));
  state.catalog.assets[0] = asset('base','Base unit',600,600,900);
  state.catalog.assets[0].offsetMm = [25,0];
  assert.throws(() => planRoomLayout(state, roomId, {run:swap}), issue('unsupported_layout_geometry'));
  state.catalog.assets[0] = asset('base','Base unit',600,600,900);
  delete state.model.placementValidationVersion;
  assert.throws(() => planRoomLayout(state, roomId, {run:swap}), issue('unsupported_layout_geometry'));
});

test('rejects a blocked run and selects the next width when an obstacle blocks only the wider table', () => {
  const state = fixture();
  state.design.instances.push(item('run-obstruction','basket',3200));
  assert.throws(() => planRoomLayout(state, roomId, {run:extend}), issue('solid_overlap'));

  const insertState = fixture();
  insertState.design.instances.push(item('table-obstruction','basket',1975,1500));
  const [edit] = planRoomLayout(insertState, roomId, {insert});
  assert.deepEqual(edit.instance, item('table','small-table',1625,1500));
  insertState.design.instances.at(-1).xMm = 1700;
  assert.throws(() => planRoomLayout(insertState, roomId, {insert}),
    error => issue('layout_no_fit')(error) && error.details.obstruction.kind === 'solid_overlap');
});

test('allows windows over a run and refuses placement that obscures the measured opening', () => {
  const state = fixture();
  state.model.openings.push({id:'workroom-window', kind:'window', wallId:'workroom-0',
    offsetMm:2650, widthMm:1000, sillMm:1000, heightMm:1000});
  assert.equal(planRoomLayout(state, roomId, {run:extend}).length, 3);
  assert.equal(planRoomLayout(state, roomId, {insert}).length, 1);
  state.model.openings[0].sillMm = 800;
  assert.throws(() => planRoomLayout(state, roomId, {run:extend}), issue('layout_opening_clearance'));
});

test('refuses runs near a door and allows layouts outside the protected opening span', () => {
  const state = fixture({rotate:true});
  state.model.openings.push({id:'garden-door', kind:'door', wallId:'workroom-0',
    offsetMm:100, widthMm:800, sillMm:0, heightMm:2050});
  assert.equal(planRoomLayout(state, roomId, {run:extend}).length, 3);
  assert.throws(() => planRoomLayout(state, roomId, {run:swap}), issue('layout_opening_clearance'));
});

test('checks placement bounds and rejects retained meshes without verified obstacle shapes', () => {
  const state = fixture();
  state.model.walls = [];
  state.model.rooms[0].polygonMm = [[7400,-1200],[12400,-1200],[12400,1800],[9325,1800],
    [9325,400],[9275,400],[9275,1800],[7400,1800]];
  const [edit] = planRoomLayout(state, roomId, {insert});
  assert.equal(edit.instance.assetRevision, 'small-table');
  state.model.meshes = [{id:'built-in', roomId}];
  assert.throws(() => planRoomLayout(state, roomId, {insert}), issue('unsupported_layout_geometry'));
});

test('enforces closed proposal shapes and fresh, unique IDs', () => {
  const state = fixture();
  for (const proposal of [{run:extend, insert}, {insert:{...insert, assetRevision:'mid-table'}}, {run:{...swap, any:true}}]) {
    assert.throws(() => planRoomLayout(state, roomId, proposal), issue('invalid_layout_proposal'));
  }
  assert.throws(() => planRoomLayout(state, roomId, {insert:{...insert, id:'bench'}}), issue('duplicate_layout_id'));
  assert.throws(() => planRoomLayout(state, roomId, {run:{...swap, units:[['same','base'],['same','base']]}}), issue('duplicate_layout_id'));
  assert.throws(() => planRoomLayout(state, roomId, {insert:{...insert, gapMm:'100'}}), issue('invalid_layout_gap'));
  const bad = {...extend, units:[['left','asset-missing']]};
  assert.throws(() => planRoomLayout(state, roomId, {run:bad}), issue('unknown_asset'));
});

test('centers the widest item between facing edges, independent of anchor widths', () => {
  const state = fixture({rotate:true});
  const center = ['bench','shelf'];
  const request = {id:'fitted',widest:'Ash table',center};
  const edits = planRoomLayout(state,roomId,{insert:request});
  assert.deepEqual(edits.map(e=>e.instance),[item('fitted','big-table',1750,1500)]);
  for(const bad of [[], ['bench'], ['bench','bench']]){
    assert.throws(()=>planRoomLayout(state,roomId,{insert:{...request,center:bad}}),issue('invalid_layout_anchors'));
  }
  assert.throws(()=>planRoomLayout(state,roomId,{insert:{...request,gapMm:0}}),issue('invalid_layout_proposal'));
});

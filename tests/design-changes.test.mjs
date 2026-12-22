import {strict as assert} from 'node:assert';
import test from 'node:test';
import {applyDesignSelection, designChanges, editDesign, publicDesign, selectDesign} from '../shared/design-changes.mjs';

function workshop() {
  const asset = {id:'private/source',name:'Work table',widthMm:800,depthMm:500,heightMm:800,source:'private product URL',
    placementEnvelope:{support:'floor',minMm:[-400,-250,0],maxMm:[400,250,800],
      solids:[{minMm:[-400,-250,0],maxMm:[400,250,800],notes:'private measurements'}]}};
  const chair = {id:'private/chair',name:'Drafting chair',widthMm:500,depthMm:400};
  const table = {id:'table',assetRevision:asset.id,roomId:'studio',xMm:1500,yMm:1000,zMm:0,yawDeg:0};
  return {
    model:{schemaVersion:1, levels:[{id:'mezz',name:'Mezzanine',elevationMm:2300}],
      rooms:[{id:'studio',levelId:'mezz',name:'Studio',polygonMm:[[0,0],[5000,0],[5000,4000],[0,4000]],notes:'private'}],
      walls:[{id:'s',roomIds:['studio'],name:'South wall',startMm:[0,0],endMm:[5000,0],thicknessMm:120,heightMm:2800,
        boundaryAttachments:[{id:'span',roomId:'studio',edgeIndex:0,fromMm:0,toMm:5000,toleranceMm:0,
          sourceRef:'private plan',evidenceId:'scan'}],sourceParameters:{name:'private builder'}}],
      openings:[{id:'entry',wallId:'s',kind:'door',offsetMm:500,widthMm:900,heightMm:2200,sillMm:0,
        sourceParameters:{material:'private trim'}}],
      meshes:[{id:'shell',levelId:'mezz',assetRevision:'private geometry',editableParameters:[]}]},
    design:{schemaVersion:1,geometryRevision:'private revision',instances:[table,
      {...table,id:'seat',assetRevision:chair.id,xMm:3300}]},
    catalog:{assets:[asset,chair,{id:'unused',name:'private unplaced item'}]},
    records:{evidence:[{id:'scan',sourcePath:'private path'}]},boards:{notes:'private board'},
    source:{commit:'private source'},viewer:{version:'private build'},
  };
}

test('the editable copy keeps dimensions and validation constraints but strips source, unused assets and evidence', () => {
  const original = workshop(), base = publicDesign(original);
  assert.doesNotMatch(JSON.stringify(base),/private|unused|scan/);
  assert.equal(base.catalog.assets.length,2);
  assert.equal(base.catalog.assets[0].id,base.design.instances[0].assetRevision);
  assert.equal(base.catalog.assets[0].name,'Work table');
  assert.equal(base.catalog.assets[0].placementEnvelope.solids[0].maxMm[2],800);
  assert.throws(() => editDesign(base,[{type:'resize_wall',id:'s',endMm:[4500,0]}]),/recorded wall/);
  assert.throws(() => editDesign(base,[{type:'resize_wall',id:'s',boundaryAttachments:[]}]),/boundary references/);
  assert.throws(() => editDesign(base,[{type:'record_decision',record:{id:'owner'}}]),{code:'unsupported_edit'});
  assert.throws(() => editDesign(base,[{type:'move_furniture',id:'table',pose:{xMm:5500}}]),/outside the room/);
  base.model.walls[0].startMm[0] = 900;
  assert.equal(original.model.walls[0].startMm[0],0);
});

test('a selective proposal includes the final object changes, leaves experiments in the fork and retains private fields', () => {
  const original = workshop(), base = publicDesign(original);
  const draft = editDesign(base,[
    {type:'move_furniture',id:'table',pose:{xMm:1950}},
    {type:'move_furniture',id:'table',pose:{xMm:2150,yawDeg:90}},
    {type:'resize_wall',id:'s',heightMm:3100},
    {type:'edit_opening',id:'entry',widthMm:1200,doorType:'inline-sliding',faceSide:'left'},
    {type:'move_furniture',id:'seat',pose:{xMm:3550}},
    {type:'move_furniture',id:'seat',pose:{xMm:3300}},
  ]);
  const changes = designChanges(base,draft);
  assert.equal(changes.length,3);
  const table = changes.find(row => row.id === 'instances:table');
  assert.equal(table.title,'Work table');
  assert.equal(table.detail,'Moved 650 mm right on plan · Angle 0° → 90°');
  assert.equal(table.before.xMm,1500);
  assert.equal(table.after.xMm,2150);
  const door = changes.find(row => row.id === 'openings:entry');
  assert.equal(door.kind,'modified');
  assert.equal(door.roomId,'studio');
  assert.equal(door.levelId,'mezz');
  assert.equal(door.title,'Door · South wall');
  assert.match(door.detail,/Width 900 → 1200 mm.*Sliding \(left\)/);
  const ids = ['walls:s','openings:entry'];
  const preview = selectDesign(base,draft,ids);
  assert.deepEqual(designChanges(base,preview).map(row => row.id),ids);
  assert.deepEqual(preview.design,base.design);
  const merged = applyDesignSelection(base,draft,ids,original);
  const expected = workshop();
  expected.model.walls[0].heightMm = 3100;
  Object.assign(expected.model.openings[0],{widthMm:1200,doorType:'inline-sliding',faceSide:'left'});
  assert.deepEqual(merged,expected);
  assert.deepEqual(original,workshop());
  assert.deepEqual(publicDesign(merged),preview);
  assert.equal(draft.design.instances[0].xMm,2150);
  assert.deepEqual(selectDesign(base,draft,[]),base);
  assert.throws(() => applyDesignSelection(base,draft,[],original),{code:'invalid_selection'});
  assert.throws(() => selectDesign(base,draft,['walls:s','walls:s']),{code:'invalid_selection'});
  assert.throws(() => selectDesign(base,draft,['instances:seat']),{code:'invalid_selection'});
  assert.throws(() => applyDesignSelection(base,draft,ids,merged),{code:'base_mismatch'});
});

test('a new opening needs its wall and removing a wall requires the related opening removal', () => {
  const original = workshop(), base = publicDesign(original);
  const draft = editDesign(base,[
    {type:'remove_wall',id:'s'},
    {type:'add_wall',id:'n',roomIds:['studio'],name:'North wall',startMm:[0,4000],endMm:[5000,4000],heightMm:2600,thicknessMm:110},
    {type:'add_window',id:'sky',wallId:'n',offsetMm:2200,sillMm:850,widthMm:1200,heightMm:1200},
  ]);
  const changes = designChanges(base,draft);
  assert.equal(changes.find(row => row.id === 'openings:entry').after,null);
  assert.equal(changes.find(row => row.id === 'openings:sky').before,null);
  assert.throws(() => selectDesign(base,draft,['openings:sky']),
    error => error.code === 'dependent_changes' && error.details.requiredChangeIds[0] === 'walls:n' && error.message.includes('North wall'));
  assert.throws(() => selectDesign(base,draft,['walls:s']),
    error => error.code === 'dependent_changes' && error.details.requiredChangeIds[0] === 'openings:entry');
  const subset = applyDesignSelection(base,draft,['walls:n','openings:sky'],original);
  assert.deepEqual(subset.model.walls.map(w => w.id),['s','n']);
  assert.deepEqual(subset.model.openings.map(w => w.id),['entry','sky']);
  assert.deepEqual(applyDesignSelection(base,draft,changes.map(row => row.id),original).model.walls.map(w => w.id),['n']);
});

test('placement aliases remain stable when the first item is removed, and additions resolve to original assets', () => {
  const original = workshop(), base = publicDesign(original);
  const draft = editDesign(base,[
    {type:'remove_furniture',id:'table'},
    {type:'place_furniture',instance:{...base.design.instances[0],id:'workbench',xMm:1200}},
    {type:'set_room_footprint',id:'studio',polygonMm:[[0,0],[5000,0],[5000,4500],[0,4500]]},
  ]);
  const ids = designChanges(base,draft).map(change => change.id);
  assert.deepEqual(ids,['rooms:studio','instances:table','instances:workbench']);
  const merged = applyDesignSelection(base,draft,ids,original);
  assert.equal(merged.design.instances[1].assetRevision,original.design.instances[0].assetRevision);
  const review = designChanges(base,publicDesign(merged,original));
  assert.deepEqual(review.map(change => change.id),ids);
  assert.equal(review[0].detail,'20 m² → 22.5 m²');
  assert.equal(review[1].title,'Work table');
  assert.equal(review[2].title,'Work table');
});

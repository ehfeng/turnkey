// Measured catalog modules. This tests the layout of a run, not joinery or finish changes.
import assert from 'node:assert/strict';

const roomId='galley';
function item(id,assetRevision,xMm) {
  return {id,roomId,assetRevision,xMm,yMm:360,zMm:0,yawDeg:0};
}

function setup(state) {
  const polygonMm=[[5000,0],[10000,0],[10000,3000],[5000,3000]];
  state.model.rooms.push({id:roomId,name:'Galley',levelId:'stone',originMm:[5000,0],polygonMm});
  polygonMm.forEach((startMm,i)=>state.model.walls.push({
    id:'galley-wall-'+i,roomIds:[roomId],startMm,endMm:polygonMm[(i+1)%4],heightMm:2600,thicknessMm:120,
  }));
  for(const [id,name,widthMm,heightMm] of [
    ['base-60','Base cabinet',600,900],['drawer-45','Narrow drawer cabinet',450,900],
    ['drawer-75','Wide drawer cabinet',750,900],['wash-60','Dishwasher',600,870],['tall-60','Tall pantry',600,2200],
  ]) {
    state.catalog.assets.push({id,name,widthMm,depthMm:600,heightMm,
      placementEnvelope:{support:'floor',minMm:[-widthMm/2,-300,0],maxMm:[widthMm/2,300,heightMm]}});
  }
  state.design.instances.push(item('old-left','base-60',675),item('old-right','base-60',1275),
    item('dishwasher','wash-60',1900),item('pantry','tall-60',4525));
}

// Check the entire stored state independently of the proposed commands. Compare
// by ID so simultaneous placements can be submitted in either order.
function checkRun(before,after,removed,added,expectedGaps) {
  const expected=structuredClone(before);
  const newItems=after.design.instances.filter(i=>!before.design.instances.some(old=>old.id===i.id)).sort((a,b)=>a.xMm-b.xMm);
  assert.equal(newItems.length,added.length);
  expected.design.instances=expected.design.instances.filter(row=>!removed.includes(row.id)).concat(
    added.map((unit,i)=>({...unit,id:newItems[i].id})));
  const actual=structuredClone(after);
  for(const state of [expected,actual]) state.design.instances.sort((a,b)=>a.id.localeCompare(b.id));
  assert.deepEqual(actual,expected);
  const run=after.design.instances.filter(row=>row.roomId===roomId).sort((a,b)=>a.xMm-b.xMm);
  const bounds=run.map(row=>{
    const asset=after.catalog.assets.find(a=>a.id===row.assetRevision);
    assert.equal(row.yMm-asset.depthMm/2,60,'back meets the inner face of the 120 mm wall');
    return [row.xMm-asset.widthMm/2,row.xMm+asset.widthMm/2];
  });
  assert.equal(bounds[0][0],375);
  assert.equal(bounds.at(-1)[1],4825);
  assert.deepEqual(bounds.slice(1).map(([left],i)=>left-bounds[i][1]),expectedGaps);
}

export const cases={
  swap:{
    roomId,setup,
    request:'Replace the two base cabinets left of the dishwasher with a 45 cm drawer cabinet then a 75 cm drawer cabinet in increasing x order. Keep the same outer edges, no gap between them, and the same depth, floor level and facing. Save together without changing anything else.',
    check:(before,after)=>checkRun(before,after,['old-left','old-right'],
      [item('c1','drawer-45',600),item('c2','drawer-75',1200)],[0,25,2025]),
  },
  build:{
    roomId,setup,
    request:'Build a new cabinet run between the dishwasher and pantry. In increasing x order add a 60 cm base, a 75 cm drawer cabinet and a 60 cm base. Match the existing base cabinets’ back line, floor level and facing, with no gaps between the new units. Leave 25 mm at the dishwasher and 50 mm at the pantry. Save the run together and keep all existing pieces.',
    check:(before,after)=>checkRun(before,after,[],
      [item('c1','base-60',2525),item('c2','drawer-75',3200),item('c3','base-60',3875)],[0,25,25,0,0,50]),
  },
};

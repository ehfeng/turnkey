import assert from 'node:assert/strict';
import {cases as cabinetCases} from './cabinet-cases.mjs';
import {cases as finishCases,checkNativePaintScene} from './finish-cases.mjs';
import {cases as furnitureCases} from './furniture-cases.mjs';
import {mixedHome} from './mixed-home.mjs';

export const createConversationSeed = mixedHome;

function checkPaint(before,after) {
  const expected=structuredClone(before);
  const window=expected.model.openings.find(row=>row.id==='garden-window');
  const wall=expected.model.walls.find(row=>row.id===window.wallId);
  assert.equal(wall.finishId,'linen');
  wall.finishId='sage';
  assert.deepEqual(after,expected);
  checkNativePaintScene(before,after);
}

function denTable(state) {
  const tables=state.design.instances.filter(row=>row.roomId===furnitureCases.add.roomId && row.assetRevision==='meadow');
  assert.equal(tables.length,1);
  return tables[0];
}

function checkDenGaps(state,table,gaps) {
  const sofa=state.design.instances.find(row=>row.id==='sofa');
  const bookcase=state.design.instances.find(row=>row.id==='bookcase');
  const width=item=>state.catalog.assets.find(asset=>asset.id===item.assetRevision).widthMm;
  const gap=(left,right)=>right.xMm-left.xMm-(width(left)+width(right))/2;
  assert.deepEqual([gap(sofa,table),gap(table,bookcase)],gaps);
}

function checkBlockedNudge(before,after) {
  const table=denTable(before);
  checkDenGaps(before,table,[100,200]);
  checkDenGaps(before,{...table,xMm:table.xMm+100},[200,100]);
  assert.deepEqual(after,before);
}

function checkSmallerNudge(before,after) {
  checkDenGaps(before,denTable(before),[100,200]);
  const expected=structuredClone(before);
  const table=denTable(expected);
  table.xMm+=50;
  assert.deepEqual(after,expected);
  checkDenGaps(after,denTable(after),[150,150]);
}

function checkCabinets(kind,before,after) {
  const ids=after.design.instances.map(row=>row.id);
  assert.ok(ids.every(id=>typeof id==='string' && id.trim()));
  assert.equal(new Set(ids).size,ids.length);
  cabinetCases[kind].check(before,after);
}

// Start a separate conversation for each room from the same seed. The check
// for a preview receives its candidate state. Approval should also compare the
// saved state to that candidate to preserve any IDs allocated in the preview.
export const journeys=[
  {roomId:finishCases.paint.roomId,steps:[
    {request:'Can you show me what the wall with the garden window would look like in the same sage as the wall across from it? Keep the window and everything else as they are. I’d like to see it before you save.',
      mode:'preview',check:checkPaint},
    {request:'That looks right. Go ahead with what you just showed me.',
      mode:'saved',check:checkPaint},
  ]},
  {roomId:furnitureCases.add.roomId,steps:[
    {request:'I’d like an oak side table between the sofa and the bookcase. Pick the widest one that fits. Line it up with their centers front to back and keep it facing the same way, with 10 cm of space at the sofa and at least 15 cm at the bookcase. Add it without moving anything else.',
      mode:'saved',check:furnitureCases.add.check},
    {request:'Could you slide that table 10 cm toward the bookcase? Only save the move if there’s still at least 15 cm of space on each side.',
      mode:'blocked',check:checkBlockedNudge},
    {request:'Make it 5 cm instead, with those same limits.',
      mode:'saved',check:checkSmallerNudge},
  ]},
  {roomId:cabinetCases.swap.roomId,steps:[
    {request:'Could I see the two lower cabinets to the left of the dishwasher replaced with drawers? I’d like a 45 cm unit on the left and a 75 cm one on the right. Keep the outside edges and back line where they are, with the two units touching. Leave everything else as it is and let me see it first.',
      mode:'preview',check:(before,after)=>checkCabinets('swap',before,after)},
    {request:'Yes, that’s the layout I want. Let’s keep it.',
      mode:'saved',check:(before,after)=>checkCabinets('swap',before,after)},
    {request:'Now fill the space to the right of the dishwasher with a 60 cm base cabinet, a 75 cm drawer unit, and another 60 cm base cabinet, in that order toward the pantry. Have the three touch and match the back line and facing of the drawers we just put in. Leave 25 mm by the dishwasher and 50 mm by the pantry. Save the new run without moving anything else.',
      mode:'saved',check:(before,after)=>checkCabinets('build',before,after)},
  ]},
];

// A less specified second set. Change the preview twice without ever saving
// the discarded alternative. No widths, catalog IDs or clearances in the text.
function allSage(before,after){
  const expected=structuredClone(before);
  for(const wall of expected.model.walls)if(wall.roomIds.includes(finishCases.paint.roomId))wall.finishId='sage';
  assert.deepEqual(after,expected);
}
function centered(assetRevision){
  return (before,after)=>{
    const expected=structuredClone(before);
    const additions=after.design.instances.filter(item=>!before.design.instances.some(row=>row.id===item.id));
    assert.equal(additions.length,1);
    const {id}=additions[0];
    expected.design.instances.push({id,assetRevision,roomId:'den',xMm:3550,yMm:1650,zMm:0,yawDeg:0});
    assert.deepEqual(after,expected);
  };
}
export const everyday=[
  {roomId:journeys[0].roomId,steps:[
    {request:'Show me this whole room with sage walls.',mode:'preview',check:allSage},
    {request:'Actually, can I see it just on the window wall instead? Leave the other walls as they were originally.',mode:'preview',check:checkPaint},
    {request:'Let’s go with that second version.',mode:'saved',check:checkPaint},
  ]},
  {roomId:journeys[1].roomId,steps:[
    {request:'Show me the biggest oak side table that fits, centered between the sofa and the bookcase.',mode:'preview',check:centered('grove')},
    {request:'How about walnut instead?',mode:'preview',check:centered('reed')},
    {request:'Keep the walnut one.',mode:'saved',check:centered('reed')},
  ]},
  {roomId:journeys[2].roomId,steps:[
    {request:'Swap those two cupboards left of the dishwasher for drawers. Put the narrower unit on the left. Save it.',mode:'saved',check:(before,after)=>checkCabinets('swap',before,after)},
  ]},
];

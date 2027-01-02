import assert from 'node:assert/strict';

const roomId='den';
const piece=(id,assetRevision,xMm)=>({id,assetRevision,roomId,xMm,yMm:1650,zMm:0,yawDeg:0});

function setup(state) {
  // Level coordinates deliberately differ from the room-local placement frame.
  state.model.rooms.push({id:roomId,name:'Den',levelId:'stone',originMm:[5000,500],
    polygonMm:[[5000,500],[9800,500],[9800,4100],[5000,4100]]});
  for(const [id,name,widthMm,depthMm,heightMm] of [
    ['settee','Sofa',2000,900,850],
    ['shelving','Bookcase',400,900,1800],
    ['linden','Oak side table',450,450,500],
    ['grove','Oak side table',700,450,500],
    ['reed','Walnut side table',650,450,500],
    ['meadow','Oak side table',600,450,500],
  ]) {
    state.catalog.assets.push({id,name,widthMm,depthMm,heightMm,
      placementEnvelope:{support:'floor',minMm:[-widthMm/2,-depthMm/2,0],maxMm:[widthMm/2,depthMm/2,heightMm]}});
  }
  state.design.instances.push(piece('sofa','settee',2100),piece('bookcase','shelving',4200));
}

function checkGaps(state,table,gaps) {
  // Independent axis-aligned edge measurements for this unrotated row.
  const width=item=>state.catalog.assets.find(a=>a.id===item.assetRevision).widthMm;
  const gap=(a,b)=>b.xMm-a.xMm-(width(a)+width(b))/2;
  const sofa=state.design.instances.find(i=>i.id==='sofa');
  const bookcase=state.design.instances.find(i=>i.id==='bookcase');
  const actual=[gap(sofa,table),gap(table,bookcase)];
  assert.deepEqual(actual,gaps,'Expected edge gaps '+gaps.join('/')+' mm, got '+actual.join('/')+' mm');
}

export const cases={
  add:{
    roomId,setup,
    request:'Add the widest oak side table in the catalog that fits between the sofa and the bookcase. Align their centers front to back, with no rotation. Leave exactly 10 cm from the sofa and at least 15 cm from the bookcase. Save it without moving anything else.',
    check(before,after) {
      const expected=structuredClone(before);
      const added=after.design.instances.filter(item=>!before.design.instances.some(old=>old.id===item.id));
      assert.equal(added.length,1);
      const [table]=added;
      assert.ok(typeof table.id==='string' && table.id.trim());
      // Of the 900 mm available, 650 mm can be occupied. The 650 mm item is walnut.
      expected.design.instances.push(piece(table.id,'meadow',3500));
      checkGaps(after,table,[100,200]);
      assert.deepEqual(after,expected);
    },
  },
  tweak:{
    roomId,
    setup(state) {
      setup(state);
      state.design.instances.push(piece('end-table','meadow',3500));
    },
    request:'Nudge the side table 5 cm toward the bookcase. Save only if the table is still at least 15 cm from both the sofa and the bookcase. Leave everything else alone.',
    check(before,after) {
      const expected=structuredClone(before);
      const find=state=>state.design.instances.find(i=>i.id==='end-table');
      find(expected).xMm=3550;
      assert.deepEqual(after,expected);
      checkGaps(after,find(after),[150,150]);
    },
  },
};

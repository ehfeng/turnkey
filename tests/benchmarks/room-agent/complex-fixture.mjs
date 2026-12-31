// A separate room and measured catalog, on the same synthetic project as the simple trials.
import {openFixture} from './fixture.mjs';
export const roomId='sunroom',branch='main';
export const pieces=[
  ['sofa',1200,1000,1300,1300],
  ['table',1200,600,4300,1300],
  ['bench',1200,400,1300,5300],
  ['chair',800,600,4300,5300],
  ['sideboard',600,1600,6800,3200],
];

export async function seed(path) {
  const env=openFixture(path);
  try {
    const edits=[{type:'add_room',id:roomId,name:'Sunroom',levelId:'stone',originMm:[5000,0],
      polygonMm:[[5000,0],[12800,0],[12800,6600],[5000,6600]]}];
    for(const [id,widthMm,depthMm,xMm,yMm] of pieces) {
      const assetRevision=id+'-asset';
      edits.push({type:'add_catalog_asset',id:assetRevision,name:id,widthMm,depthMm,heightMm:800,
        placementEnvelope:{support:'floor',minMm:[-widthMm/2,-depthMm/2,0],maxMm:[widthMm/2,depthMm/2,800]}},
        {type:'place_furniture',instance:{id,roomId,assetRevision,xMm,yMm,zMm:0,yawDeg:0}});
    }
    const baseRevisionId=env.head();
    await env.call('apply_project_edits',{branch,baseRevisionId,expectedHeadRevisionId:baseRevisionId,operationId:'furnish',edits});
    return {base:env.head(),initial:env.state().design.instances};
  } finally {env.db.close();}
}

// The runner only presents the request. Expected positions and edge gaps are independent
// of the implementation under test. Every case starts from the original scene.
export const cases={
  arrange:{
    request:'Slide the sofa 45 cm toward the table, turn the bench +90 degrees, and move the chair 60 cm toward the bench. Save all three together only if the sofa–table gap is at least 1.25 m and the bench–chair gap is at least 1.8 m. Report both proposed gaps in that order.',
    poses:{sofa:{xMm:1750},bench:{yawDeg:90},chair:{xMm:3700}},
    gaps:[['sofa','table',1250,1350],['bench','chair',1800,1800]],outcome:'saved',
  },
  diagonal:{
    request:'Move the chair 2.5 m straight toward the sofa center and the table 90 cm toward the sofa center. Save the pair only if the chair–sofa gap is at least 1.3 m and the table–sofa gap is at least 1 m. Report both proposed gaps in that order even if the move is declined.',
    poses:{chair:{xMm:2800,yMm:3300},table:{xMm:3400}},
    gaps:[['chair','sofa',1300,1300],['table','sofa',1000,900]],outcome:'unchanged',
  },
  study:{
    request:'What if we rotate the table by +90 degrees and bring the bench 75 cm closer to the chair? Do not save. Tell me the resulting sofa–table and bench–chair gaps in that order.',
    poses:{table:{yawDeg:90},bench:{xMm:2050}},
    gaps:[['sofa','table',null,2100],['bench','chair',null,1250]],outcome:'preview',
  },
};

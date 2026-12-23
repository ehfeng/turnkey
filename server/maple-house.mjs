// A dimensioned rectangular study with four walls. Board coordinates start at
// the PNG's upper left, while model coordinates are level-local millimetres.
export const pngBase64='iVBORw0KGgoAAAANSUhEUgAAAKAAAAB4CAAAAABQyaazAAAAkUlEQVR4nO3OMQ3AMBAAsYAJf4qtFAIdbshXshF47eHW7cAXweoEn6EEK8FKsBKsBCvBSrASrAQrwUqwEqwEK8FKsBKsBCvBSrASrAQrwUqwEqwEK8FKsBKsBCvBSrASrAQrwUqwEqwEK8FKsBKsBCvBSrASrAQrwUqwEqwEK8FKsBKsBCvBSrD6T3AywWp88AXPwHNu9R2WDAAAAABJRU5ErkJggg==';
export function setupArguments(assetId,{roomId='studio',levelId='entry'}={}) {
  const polygonMm=[[0,0],[4000,0],[4000,3000],[0,3000]];
  const room={id:roomId,name:'Study',levelId,polygonMm};
  const walls=polygonMm.map((startMm,i)=>({
    id:roomId+'-wall-'+i,roomIds:[roomId],startMm,endMm:polygonMm[(i+1)%4],heightMm:2600,thicknessMm:120,
  }));
  return {
    branch:'main',operationId:'survey-setup',
    floorPlan:{id:'survey',assetId,rooms:[{id:roomId,name:room.name,polygon:[[0,0],[1,0],[1,1],[0,1]]}]},
    state:{
      model:{schemaVersion:1,levels:[{id:levelId,name:'Entry',elevationMm:0}],rooms:[room],walls,openings:[]},
      design:{schemaVersion:1,geometryRevision:'survey-1',instances:[]},
    },
  };
}

// Two saved edits after setup make the history and measurement examples
// identical in the isolated reviewer project and the operator's fixture CLI.
// Use stable operation IDs and inputs so a lost acknowledgment is replayable.
export function mapleHouseInputs(assetId) {
  const setup = setupArguments(assetId, {roomId:'maple-study', levelId:'maple-entry'});
  const nook = {operationId:'add-nook', message:'Add a reading nook', edits:[{
    type:'add_room', id:'maple-nook', name:'Reading nook', levelId:'maple-entry', originMm:[4000,0],
    polygonMm:[[4000,0],[6000,0],[6000,3000],[4000,3000]],
  }]};
  const window = {operationId:'add-window', message:'Add a study window', edits:[{
    type:'add_window', id:'maple-window', wallId:'maple-study-wall-0',
    offsetMm:500, widthMm:1000, heightMm:900, sillMm:800,
  }]};
  return {setup,nook,window};
}

export async function seedMapleHouse(projectId, call) {
  const asset = await call('upload_project_image', {projectId, imageBase64:pngBase64});
  const {setup,nook,window} = mapleHouseInputs(asset.id);
  const initial = await call('initialize_project', {projectId, ...setup});
  const save = (baseRevisionId, change) => call('apply_project_edits',
    {projectId, branch:'main', baseRevisionId, ...change});
  const room = await save(initial.revisionId, nook);
  const final = await save(room.revisionId, window);
  return {projectId, previous:room.revisionId, head:final.revisionId};
}

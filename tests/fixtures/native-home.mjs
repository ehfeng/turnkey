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

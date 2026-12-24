import {ObjectLoader} from 'three';
import {apartmentDimensions} from './public-dimensions.mjs';
import {createProjectStage} from '../preview/project-stage.mjs';
import {mountReviewNavigation} from '../preview/review-navigation.mjs';

// The same stage and navigation as a revision preview, with public, bundled
// geometry in place of a project's blob directory. No page URL or account state.
export async function mountRoom(host,{state,alternate,blobs,scenery},layout) {
  const designs=[state.design,alternate];
  const overviewScenery=scenery && new ObjectLoader().parse(scenery);
  const levelScenery=new Map();
  for(const {id} of state.model.levels) {
    const trunk=overviewScenery?.getObjectByName('trunk-'+id);
    if(trunk)levelScenery.set(id,trunk.removeFromParent());
  }
  state.design=designs[layout];
  const stage=createProjectStage(host,{
    authored:true,floorNavigation:true,escapeTarget:host,
    overviewScenery,levelScenery,
    // Frame the occupied ring without the stair flight below or spires above it.
    reviewLevelFrame(id) {
      const level=state.model.levels.find(row=>row.id===id);
      if(level)return {center:[0,level.elevationMm/1000+(id==='main'?-1.02:.4),0],radius:id==='roof'?5.45:6.7};
    },
    assetUrl:hash=>hash,fetchAsset:hash=>Response.json(blobs[hash]),
  });
  // Match the tabletop contours in the plan so corner bounds don't
  // overlap the chairs arranged around the round table.
  const oval=Array.from({length:32},(_,i)=>[Math.cos(i*Math.PI/16),Math.sin(i*Math.PI/16)]);
  const navigation=mountReviewNavigation({host,stage,state,escapeTarget:host,frameSelectedFloor:true,
    planOutline:({assetRevision})=>['feast-table','coffee-table'].includes(assetRevision)?oval:undefined,
    hintsHost:host.closest('figure')?.querySelector('figcaption'),revisionId:state.design.geometryRevision});
  // Scrolling past the homepage preview should still scroll the page.
  function wheel(event) {
    if(!host.matches(':focus-within'))event.stopPropagation();
  }
  host.addEventListener('wheel',wheel,{capture:true,passive:true});
  let clearDimensions;
  function dispose() {
    clearDimensions?.();
    host.removeEventListener('wheel',wheel,true);
    navigation.dispose();
    stage.dispose();
    const resources=new Set();
    const collectResources=node=>{
      if(node.geometry)resources.add(node.geometry);
      if(node.material)for(const material of [].concat(node.material))resources.add(material);
    };
    overviewScenery?.traverse(collectResources);
    for(const section of levelScenery.values())section.traverse(collectResources);
    for(const resource of resources)resource.dispose();
  }
  await navigation.ready;
  if(!stage.isDisplaying(state,null)||!stage.status().complete) {
    dispose();
    throw Error('Mallorn House demo unavailable.');
  }

  // Look across the near terraces so the trunk crossing all three levels is visible.
  stage.applyPose({position:[17.1,23.9,35.76],target:[0,2.28,-.45],zoom:1.35});
  clearDimensions=apartmentDimensions(host,stage,state);
  return {
    dispose,
    setLayout(index) {
      if(state.design===designs[index])return;
      state.design=designs[index];
      const params=navigation.getParams();
      if(!['house','level/main','room/living'].includes(params.get('scope')))params.set('scope','level/main');
      return navigation.navigate(params);
    },
  };
}

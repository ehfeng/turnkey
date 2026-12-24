import {ObjectLoader} from 'three';
import {apartmentDimensions} from './public-dimensions.mjs';
import {createProjectStage} from '../preview/project-stage.mjs';
import {mountReviewNavigation} from '../preview/review-navigation.mjs';

// The same stage and navigation as a revision preview, with public, bundled
// geometry in place of a project's blob directory. No page URL or account state.
export async function mountRoom(host,{state,alternate,blobs,scenery},layout) {
  const designs=[state.design,alternate];
  const assemblyLabel='Whole treehouse';
  const overviewScenery=scenery && new ObjectLoader().parse(scenery);
  state.design=designs[layout];
  const stage=createProjectStage(host,{
    authored:true,measuredFloorSamples:true,floorNavigation:true,escapeTarget:host,
    assemblyLabel,overviewScenery,
    assetUrl:hash=>hash,fetchAsset:hash=>Response.json(blobs[hash]),
  });
  const navigation=mountReviewNavigation({host,stage,state,escapeTarget:host,assemblyLabel,frameSelectedFloor:true,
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
    overviewScenery?.traverse(node=>{
      if(node.geometry)resources.add(node.geometry);
      if(node.material)for(const material of [].concat(node.material))resources.add(material);
    });
    for(const resource of resources)resource.dispose();
  }
  await navigation.ready;
  if(!stage.isDisplaying(state,null)||!stage.status().complete) {
    dispose();
    throw Error('Treehouse demo unavailable.');
  }

  // Frame the roots and canopy while leaving a clear view of the sofa.
  stage.applyPose({position:[5.2,12.25,17.8],target:[2,2.35,-4.15],zoom:.94});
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

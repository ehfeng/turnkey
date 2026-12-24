import {ObjectLoader} from 'three';
import {apartmentDimensions} from './public-dimensions.mjs';
import {createProjectStage} from '../preview/project-stage.mjs';
import {mountReviewNavigation} from '../preview/review-navigation.mjs';
import {readWalkthroughPose} from '../preview/walkthrough-link.mjs';

// The public project and its embedded preview share one model and asset bundle.
function mountStage(host,{state,blobs,scenery},walkthroughAddress) {
  const overviewScenery=scenery && new ObjectLoader().parse(scenery);
  const levelScenery=new Map();
  for(const {id} of state.model.levels) {
    const trunk=overviewScenery?.getObjectByName('trunk-'+id);
    if(trunk)levelScenery.set(id,trunk.removeFromParent());
  }
  const stage=createProjectStage(host,{
    authored:true,floorNavigation:true,escapeTarget:host,walkthroughAddress,
    overviewScenery,levelScenery,
    // Frame the occupied ring without the stair flight below or spires above it.
    reviewLevelFrame(id) {
      const level=state.model.levels.find(row=>row.id===id);
      if(level)return {center:[0,level.elevationMm/1000+(id==='main'?-1.02:.4),0],radius:id==='roof'?5.45:6.7};
    },
    assetUrl:hash=>hash,fetchAsset:hash=>Response.json(blobs[hash]),
  });
  function dispose() {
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
  return {stage,dispose};
}

export async function mountRoom(host,bundle,layout,{projectView,compactTools,onChange,walkthroughAddress}={}) {
  const {state,alternate}=bundle;
  const designs=[state.design,alternate];
  state.design=designs[layout];
  // The full project can still show measurable plans without a 3D context.
  let model;
  if(window.WebGL2RenderingContext) {
    try { model=mountStage(host,bundle,walkthroughAddress); }
    catch(error) {
      if(!projectView || error.code!=='webgl_unavailable')throw error;
    }
  }
  const stage=model?.stage;
  // Match the tabletop contours in the plan so corner bounds don't
  // overlap the chairs arranged around the round table.
  const oval=Array.from({length:32},(_,i)=>[Math.cos(i*Math.PI/16),Math.sin(i*Math.PI/16)]);
  const navigation=mountReviewNavigation({host,stage,state,escapeTarget:host,frameSelectedFloor:true,
    compactTools,onChange,
    planOutline:({assetRevision})=>['feast-table','coffee-table'].includes(assetRevision)?oval:undefined,
    hintsHost:host.closest('figure')?.querySelector('figcaption'),revisionId:state.design.geometryRevision});
  // Scrolling past the homepage preview should still scroll the page.
  function wheel(event) {
    if(!host.matches(':focus-within'))event.stopPropagation();
  }
  if(!projectView)host.addEventListener('wheel',wheel,{capture:true,passive:true});
  let clearDimensions;
  function dispose() {
    clearDimensions?.();
    host.removeEventListener('wheel',wheel,true);
    navigation.dispose();
    model?.dispose();
  }
  await navigation.ready;
  if(stage) {
    if(!stage.isDisplaying(state,null)||!stage.status().complete) {
      dispose();
      throw Error('Mallorn House demo unavailable.');
    }
    // Look across the terraces. Leave enough room for the stairs in portrait.
    const zoom=Math.min(1.35,1.65*host.clientWidth/host.clientHeight);
    stage.applyPose({position:[17.1,23.9,35.76],target:[0,2.28,-.45],zoom});
    if(!projectView)clearDimensions=apartmentDimensions(host,stage,state);
  }
  function restoreProjectView(locationParams) {
    const params=new URLSearchParams();
    if(locationParams.has('scope'))params.set('scope',locationParams.get('scope'));
    if(locationParams.get('view')==='plan')params.set('view','plan');
    return navigation.navigate(params,{emit:false,walkthroughPose:readWalkthroughPose(location.hash)});
  }
  if(projectView) {
    // Establish the overview camera before drilling into a linked floor or plan.
    if(projectView.has('scope') || projectView.has('view')) await restoreProjectView(projectView);
    onChange?.(navigation.getParams());
  }
  return {
    dispose,
    restoreProjectView,
    setLayout(index) {
      if(state.design===designs[index])return;
      state.design=designs[index];
      const params=navigation.getParams();
      if(!['house','level/main','room/living'].includes(params.get('scope')))params.set('scope','level/main');
      return navigation.navigate(params);
    },
  };
}

import {apartmentDimensions} from './public-dimensions.mjs';
import {createProjectStage} from '../preview/project-stage.mjs';
import {mountReviewNavigation} from '../preview/review-navigation.mjs';
import {keyHint, learnShortcut} from '../preview/keyboard-hints.mjs';

// The same stage and navigation as a revision preview, with public, bundled
// geometry in place of a project's blob directory. No page URL or account state.
export async function mountRoom(host,{state,alternate,blobs},layout) {
  const designs=[state.design,alternate];
  state.design=designs[layout];
  const stage=createProjectStage(host,{
    authored:true,floorNavigation:true,escapeTarget:host,overviewShortcuts:['demo.orbit'],
    assetUrl:hash=>hash,fetchAsset:hash=>Response.json(blobs[hash]),
  });
  const navigation=mountReviewNavigation({host,stage,state,escapeTarget:host,
    hintsHost:host.closest('figure')?.querySelector('figcaption'),revisionId:state.design.geometryRevision});
  const canvas=host.querySelector('canvas');
  const arrows={ArrowLeft:[-5,0],ArrowRight:[5,0],ArrowUp:[0,5],ArrowDown:[0,-5]};
  const orbit = keyHint('demo.orbit');
  canvas.after(orbit);
  canvas.addEventListener('keydown',event=>{
    if(stage.isWalking||event.defaultPrevented||event.isComposing||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return;
    if(!Object.hasOwn(arrows,event.key))return;
    event.preventDefault();
    stage.orbit(...arrows[event.key]);
    learnShortcut('demo.orbit');
  });
  // Scrolling past the homepage preview should still scroll the page.
  function wheel(event) {
    if(!host.matches(':focus-within'))event.stopPropagation();
  }
  host.addEventListener('wheel',wheel,{capture:true,passive:true});
  let clearDimensions;
  function dispose() {
    clearDimensions?.();
    orbit.remove();
    host.removeEventListener('wheel',wheel,true);
    navigation.dispose();
    stage.dispose();
  }
  await navigation.ready;
  if(!stage.isDisplaying(state,null)||!stage.status().complete) {
    dispose();
    throw Error('Sample apartment unavailable.');
  }

  // An opening orbit of the whole floor, leaving room for the real viewer tools.
  stage.applyPose({position:[8.35,16.2,3.9],target:[5,.71,-3.2],zoom:.945});
  clearDimensions=apartmentDimensions(host,stage,state);
  return {
    dispose,
    setLayout(index) {
      if(state.design===designs[index])return;
      state.design=designs[index];
      return navigation.navigate(navigation.getParams());
    },
  };
}

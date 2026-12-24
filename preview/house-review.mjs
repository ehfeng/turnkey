import {createProjectStage} from './project-stage.mjs';
import {mountReviewNavigation} from './review-navigation.mjs';
import {mountReviewEvidence} from './review-evidence.mjs';
import {mountReviewFurniture} from './review-furniture.mjs';
import {mountSharedReview} from './review-session.mjs';
import {reviewLocation} from './review-location.mjs';
import {readWalkthroughPose,writeWalkthroughLink} from './walkthrough-link.mjs';

export {reviewLocation};

/** Mount the review tools on a host-selected, immutable model and its blob directory. */
export async function mountHouseReview({host, tools, peerHost, navigationMenu, state, assetBase, revisionId, branch, projectId,
  lengthUnit, evidenceUrl, furnitureService, reviewSessions, presenceApi, accountName, assetUrl, fetchAsset, framingCache, reviewReady,
  onFirstView, onLocation, params = new URLSearchParams(location.search)}) {
  if (!revisionId) throw Error('Choose an exact house revision.');
  const initial = new URLSearchParams(params);
  if (!initial.has('scope') && initial.get('room')) initial.set('scope','room/'+initial.get('room'));
  // A wall link may name an alias, and sheets use the supplied length unit.
  // A 3D view can show the model and accept navigation before either arrives.
  const sheet = initial.get('scope')?.startsWith('wall/') || initial.get('view') === 'plan';
  if (sheet && reviewReady) await reviewReady;
  let activeParams = initial;
  const stage = createProjectStage(host, {
    reviewTools:tools,assetBase,assetUrl,fetchAsset,framingCache,authored:true,floorNavigation:true,reviewFixtures:true,
    walkthroughLink(levelId, pose) {
      const params = new URLSearchParams(activeParams);
      params.set('scope', 'level/'+levelId);
      for (const key of ['view','previews','history']) params.delete(key);
      const url = reviewLocation(location.href, params, revisionId);
      if (branch) url.searchParams.set('branch', branch);
      return writeWalkthroughLink(url, pose);
    },
  });
  let navigation, evidence, furniture, session, locationReplay = false;
  const updateLocation = next => {
    activeParams = new URLSearchParams(next);
    if (!locationReplay) onLocation?.(activeParams, {preserveWalkthrough:stage.isWalking});
    evidence?.refresh?.(activeParams);
    furniture?.refresh();
    session?.publish();
  };
  function firstView() {
    onFirstView?.({navigation,restore,stage});
    onFirstView = undefined;
  }
  navigation = mountReviewNavigation({host,stage,state,navigationMenu,params:initial,revisionId,lengthUnit,onChange:updateLocation,onShell:firstView,
    walkthroughPose:readWalkthroughPose(location.hash)});
  const metadata = reviewReady && reviewReady.then(descriptor => {
    evidenceUrl ??= descriptor.evidenceUrl;
    if (!sheet) {
      navigation.refreshReview();
      activeParams = navigation.getParams();
      if (descriptor.fixtures) stage.refreshReviewFixtures();
    }
  });
  await Promise.all([navigation.ready.then(firstView), metadata]);
  evidence = await mountReviewEvidence({host,stage,state,params:activeParams,revisionId,projectId,manifestUrl:evidenceUrl,
    navigate:p=>navigation.navigate(p), onChange:updateLocation});
  if (furnitureService) furniture = mountReviewFurniture({host,tools,stage,state,revisionId,branch,projectId,lengthUnit,service:furnitureService,
    getParams:()=>activeParams,navigate:p=>navigation.navigate(p),onDraft:()=>session?.publish()});
  if (reviewSessions || presenceApi) session = mountSharedReview({host,tools,peerHost,stage,navigation,revisionId,projectId,branch,presenceApi,
    roomsApi:typeof reviewSessions === 'string' ? reviewSessions : reviewSessions && '/api/rooms',
    getParams:()=>activeParams,navigate:p=>navigation.navigate(p),furniture,accountName});
  async function restore(params, walkthroughPose) {
    locationReplay=true;
    try { await navigation.navigate(params,{walkthroughPose}); } finally { locationReplay=false; }
  }
  return {stage,navigation,restore,dispose() { session?.dispose(); furniture?.dispose(); evidence?.dispose?.(); navigation.dispose(); stage.dispose(); }};
}

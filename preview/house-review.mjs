import {createProjectStage} from './project-stage.mjs';
import {mountReviewNavigation} from './review-navigation.mjs';
import {mountReviewEvidence} from './review-evidence.mjs';
import {mountReviewFurniture} from './review-furniture.mjs';
import {mountSharedReview} from './review-session.mjs';

const viewKeys = ['scope','view','option','condition','compare','previews','history','floor','cutaway','drawings','assembly','sheetLayout'];
export function reviewLocation(url, params, revisionId) {
  const next = new URL(url);
  for (const key of viewKeys) {
    if (params.has(key)) next.searchParams.set(key, params.get(key));
    else next.searchParams.delete(key);
  }
  // A room parameter is an older shortcut. Keeping it would shadow a new scope.
  next.searchParams.delete('room');
  for (const key of ['designVersion','projectRevision','version']) next.searchParams.delete(key);
  next.searchParams.set('revision', revisionId);
  return next;
}

/** Mount the review tools on a host-selected, immutable model and its blob directory. */
export async function mountHouseReview({host, tools, state, assetBase, revisionId, branch, projectId,
  evidenceUrl, furnitureService, reviewSessions, assetUrl, onLocation, params = new URLSearchParams(location.search)}) {
  if (!revisionId) throw Error('Choose an exact house revision.');
  const initial = new URLSearchParams(params);
  if (!initial.has('scope') && initial.get('room')) initial.set('scope','room/'+initial.get('room'));
  const stage = createProjectStage(host, {reviewTools:tools,assetBase,assetUrl,authored:true,floorNavigation:true,reviewFixtures:true});
  let navigation, evidence, furniture, session, locationReplay = false;
  let activeParams = initial;
  const updateLocation = next => {
    activeParams = new URLSearchParams(next);
    if (!locationReplay) onLocation?.(activeParams);
    evidence?.refresh?.(activeParams);
    furniture?.refresh();
    session?.publish();
  };
  navigation = mountReviewNavigation({host,stage,state,params:initial,revisionId,onChange:updateLocation});
  await navigation.ready;
  evidence = await mountReviewEvidence({host,stage,state,params:activeParams,revisionId,projectId,manifestUrl:evidenceUrl,
    navigate:p=>navigation.navigate(p), onChange:updateLocation});
  if (furnitureService) furniture = mountReviewFurniture({host,tools,stage,state,revisionId,branch,service:furnitureService,
    getParams:()=>activeParams,navigate:p=>navigation.navigate(p),onDraft:()=>session?.publish()});
  if (reviewSessions) session = mountSharedReview({host,tools,stage,navigation,revisionId,projectId,branch,
    getParams:()=>activeParams,navigate:p=>navigation.navigate(p),furniture});
  async function restore(params) {
    locationReplay=true;
    try { await navigation.navigate(params); } finally { locationReplay=false; }
  }
  return {stage,navigation,restore,dispose() { session?.dispose(); furniture?.dispose(); evidence?.dispose?.(); navigation.dispose(); stage.dispose(); }};
}

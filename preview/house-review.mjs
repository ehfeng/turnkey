import {createProjectStage} from './project-stage.mjs';
import {mountReviewNavigation} from './review-navigation.mjs';
import {mountReviewEvidence} from './review-evidence.mjs';
import {mountReviewFurniture} from './review-furniture.mjs';
import {mountSharedReview} from './review-session.mjs';

export {reviewLocation} from './review-location.mjs';

/** Mount the review tools on a host-selected, immutable model and its blob directory. */
export async function mountHouseReview({host, tools, state, assetBase, revisionId, branch, projectId,
  lengthUnit, evidenceUrl, furnitureService, reviewSessions, assetUrl, onLocation, params = new URLSearchParams(location.search)}) {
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
  navigation = mountReviewNavigation({host,stage,state,params:initial,revisionId,lengthUnit,onChange:updateLocation});
  await navigation.ready;
  evidence = await mountReviewEvidence({host,stage,state,params:activeParams,revisionId,projectId,manifestUrl:evidenceUrl,
    navigate:p=>navigation.navigate(p), onChange:updateLocation});
  if (furnitureService) furniture = mountReviewFurniture({host,tools,stage,state,revisionId,branch,projectId,lengthUnit,service:furnitureService,
    getParams:()=>activeParams,navigate:p=>navigation.navigate(p),onDraft:()=>session?.publish()});
  if (reviewSessions) session = mountSharedReview({host,tools,stage,navigation,revisionId,projectId,branch,
    roomsApi:typeof reviewSessions === 'string' ? reviewSessions : undefined,
    getParams:()=>activeParams,navigate:p=>navigation.navigate(p),furniture});
  async function restore(params) {
    locationReplay=true;
    try { await navigation.navigate(params); } finally { locationReplay=false; }
  }
  return {stage,navigation,restore,dispose() { session?.dispose(); furniture?.dispose(); evidence?.dispose?.(); navigation.dispose(); stage.dispose(); }};
}

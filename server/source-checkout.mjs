import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {fetchArtifactsSource} from './source-git-node.mjs';

// An early fetch belongs only to this job. Never keep the Git credential
// for compilation or materialize the project's working tree.
export async function checkoutSource(directory,{remote,token,commit},allowed) {
  const path=join(directory,'source.git');
  await mkdir(path,{mode:0o700});
  await fetchArtifactsSource(path,{remote,token,commit},allowed);
}

export function acceptsCheckout(job,input) {
  return !job.building && !job.checkout && !job.renderOutputId && !!job.checkoutCommit &&
    job.checkoutCommit===input.commit && job.cacheOwner===input.cacheOwner &&
    job.repositoryId===input.repositoryId && !(job.assetScope && input.cleanBuild) && (!job.fresh || input.cleanBuild===true);
}

export function matchesCheckout(job,{commit,cacheOwner,cleanBuild,prepared,token}) {
  if(job.checkoutCommit && (job.checkoutCommit!==commit || job.cacheOwner!==cacheOwner)) return false;
  if(!job.checkout) return !prepared;
  return prepared===true && token===undefined && job.checkout.ready && job.checkout.cleanBuild===(cleanBuild===true);
}

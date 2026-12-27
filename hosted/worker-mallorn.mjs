import {isProjectRegion} from '../shared/project-region.mjs';

// Both the signed-in website and the account connector copy the same first-party
// asset. Never accept a project ID, a URL or a model document from a client.
export function canCopyMallorn(env) {
  return env.REDIRECT_HOME === true && env.ALLOW_CREATION === true && !!env.APP_ASSETS;
}

export async function createAccountHome(env, directory, subject, input, credential, {fromMcp = false, automaticRegion} = {}) {
  const {name, slug, requestId, template, layout = 'fireside', region} = input;
  const fields = {name, slug, requestId};
  if (region !== undefined && !isProjectRegion(region))
    return {status:400, code:'invalid_region', error:'Choose an available home region.'};
  if (region !== undefined) fields.region = region;
  else if (!fromMcp && automaticRegion) fields.automaticRegion = automaticRegion;
  if (template === undefined && input.layout === undefined)
    return directory.changeHome(subject, fromMcp ? 'createFromMcp' : 'create', fields, credential);
  if (!canCopyMallorn(env) || template !== 'mallorn-house' || !['fireside','table-for-eight'].includes(layout))
    return {status:400, code:'invalid_arguments', error:'Choose an available project template and layout.'};
  try {
    const asset = new Request(new URL('/app/sample-apartment.json', env.IDENTITY_ORIGIN));
    const response = await env.APP_ASSETS.fetch(asset);
    if (!response.ok) throw Error('Missing Mallorn House model.');
    const bundle = await response.json();
    return await directory.changeHome(subject, fromMcp ? 'forkMallornFromMcp' : 'forkMallorn',
      {...fields, layout, bundle}, credential);
  } catch {
    return {status:503, code:'template_unavailable', error:'Could not copy Mallorn House. Try again.'};
  }
}

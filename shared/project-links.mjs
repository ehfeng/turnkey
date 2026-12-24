// One project identity, two permanent routes. The browser uses a human slug,
// while connector grants and API calls always name the immutable ID.
export function homePath({id, slug}, revisionId) {
  // A home registered before /mcp was reserved can still be opened by ID.
  if (slug === 'mcp') slug = undefined;
  const query = new URLSearchParams();
  if (!slug) query.set('projectId', id);
  if (revisionId) query.set('revision', revisionId);
  return '/' + (slug ? encodeURIComponent(slug) : '') + (query.size ? '?' + query : '');
}

export const connectorPath = id => '/api/projects/' + encodeURIComponent(id) + '/mcp';
export const projectIssuerPath = id => '/oauth/projects/' + encodeURIComponent(id);
export const signInPath = returnTo => '/auth/google?' + new URLSearchParams({returnTo});
export const projectInvitationPath = id => signInPath(homePath({id}));
export const homeDeletionPath = '/auth/confirm-home-deletion';

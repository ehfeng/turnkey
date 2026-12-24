// The initial page and live updates use the same two-line label on phones.
export const newDesignLabel = '<span id="design-update">New design available</span><span id="view-latest">View latest</span>';

// A fresh main selection must leave behind revision aliases, archived views and invitations.
export function latestMainUrl(base, scope) {
  const url = new URL(base);
  url.search = '';
  url.hash = '';
  if (base.searchParams.has('projectId')) url.searchParams.set('projectId', base.searchParams.get('projectId'));
  url.searchParams.set('branch', 'main');
  if (/^(?:(?:level|room)\/[^/]+|wall\/[^/]+\/[^/]+)$/.test(scope)) url.searchParams.set('scope', scope);
  return url;
}

export function versionsUrl(base, {projectId, branch, revisionId}, scope) {
  const url = new URL('/design.html', base);
  url.search = new URLSearchParams({projectId, branch, revision:revisionId});
  const room = /^(?:room|wall)\/([^/]+)/.exec(scope)?.[1];
  if (room) url.searchParams.set('room', room);
  url.searchParams.set('pane', 'versions');
  return url;
}

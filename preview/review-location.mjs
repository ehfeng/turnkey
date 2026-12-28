const viewKeys = ['scope','view','option','condition','compare','previews','history','floor','cutaway','drawings','assembly','sheetLayout'];

const panelKeys = ['previews', 'history'];
const cameraKeys = viewKeys.filter(key => !panelKeys.includes(key));

export function reviewPanelsChanged(previous, next) {
  // The host can canonicalize project and revision selectors while the view is open.
  return panelKeys.some(key => previous.get(key) !== next.get(key)) &&
    cameraKeys.every(key => previous.get(key) === next.get(key));
}

// Change views inside the current revision. Host routing and active sessions stay in place.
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

// A historical link opens a fresh view at the same host-selected project.
export function historicalReviewLocation(url, revisionId, scope) {
  const next = reviewLocation(url, new URLSearchParams({scope}), revisionId);
  const stale = ['branch','designBranch','projectBranch','checkpoint','designCheckpoint','projectCheckpoint',
    'projectMergePlan','historyScope','compareCamera','compareTo','side','camera','floorNavigation','fallback','pane','session','sessionId','token'];
  for (const key of stale) next.searchParams.delete(key);
  next.hash = '';
  return next;
}

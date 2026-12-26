// Times are relative to browser navigation, including transfer of the page and viewer.
// Only collect the first foreground visit. Never send a URL, design ID, pose or error.
export function viewerPerformance({member, performanceVersion:version}) {
  if (member !== 'true' || !version || document.hidden) return;
  const params = new URLSearchParams(location.search);
  const load = {kind:'load', view:params.get('view') === 'plan' || params.get('scope')?.startsWith('wall/') ? 'sheet' : '3d'};
  const motion = {kind:'motion',frames:0,slowFrames:0,maxGapMs:0};
  let outcome = 'failed', reported = false, closed = false, previous;
  const ms = (time = performance.now()) => Math.min(600000, Math.round(time));

  async function send(summary) {
    try {
      await fetch('/api/viewer-performance', {
        method:'POST', mode:'same-origin', credentials:'same-origin', redirect:'error',
        referrerPolicy:'no-referrer', keepalive:true, headers:{'Content-Type':'application/json'},
        body:JSON.stringify({version,...summary}),
      });
    } catch { /* Never retry or interrupt the viewer. */ }
  }
  function finish(result) {
    if (reported) return;
    reported = true;
    // Navigation can resolve after catching an initial draw failure.
    // Do not report the error screen as the first usable view.
    if (result === 'failed') delete load.firstViewMs;
    send({...load, outcome:result, elapsedMs:ms()});
  }
  function close() {
    if (closed) return;
    closed = true;
    finish('aborted');
    if (motion.frames && motion.frames < 120) send(motion);
  }
  window.addEventListener('pagehide', close, {once:true});
  document.addEventListener('visibilitychange', () => { if (document.hidden) close(); }, {once:true});

  return {
    sceneReady() { load.sceneMs = ms(); },
    firstView(host, stage, navigation, state) {
      const {reviewScope:scope, reviewView:view} = host.dataset;
      load.firstViewMs = ms();
      if (!stage) { outcome = 'fallback'; return; }
      load.view = view === '3d' ? '3d' : 'sheet';
      if (view !== '3d') { outcome = 'complete'; return; }
      // A usable shell can precede retained meshes. The navigation promise settles
      // independently of the review metadata and also resolves on a missing asset.
      navigation.ready.then(() => {
        if (host.dataset.reviewScope !== scope || host.dataset.reviewView !== view) outcome = 'aborted';
        else if (!stage.isDisplaying(state, scope.startsWith('room/') ? scope.slice(5) : null)) outcome = 'failed';
        else if (!stage.status().complete) outcome = 'incomplete';
        else {
          load.geometryMs = ms();
          outcome = 'complete';
        }
      }).catch(() => { outcome = 'failed'; });
    },
    toolsReady() {
      load.toolsMs = ms();
      finish(outcome);
    },
    failed() { finish('failed'); },
    // Only the stage's scheduled motion frames participate. A terminal frame
    // ends the interval, so a pause between two gestures never adds a slow frame.
    onMotionFrame(time, moving) {
      if (closed || motion.frames === 120 || document.hidden) return;
      if (previous !== undefined) {
        const gap = ms(time - previous);
        motion.maxGapMs = Math.max(motion.maxGapMs, gap);
        if (gap > 50) motion.slowFrames++;
        if (++motion.frames === 120) send(motion);
      }
      previous = moving ? time : undefined;
    },
  };
}

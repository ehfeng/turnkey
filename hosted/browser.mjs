import {connectSharing, sharedCamera} from './browser-saved-view.mjs';
import {reviewPanelsChanged} from '../preview/review-location.mjs';
import {mountHouseReview, reviewLocation} from '../preview/house-review.mjs';
import {viewerPerformance} from './browser-performance.mjs';
import {mountFallbackReview} from './browser-fallback.mjs';
import {createFramingCache} from './browser-framing.mjs';
import {geometryFetcher, privateViewKey, privateViewOptions, RENDER_VERSION} from './browser-geometry.mjs';
import {projectReview, savedLayoutLocation} from './browser-review.mjs';
import {prepareAccountMenu, prepareMenuShortcut, prepareSwitcher, rememberInvitation, restoreInvitation} from './browser-homes.mjs';
import {prepareProjectMenu} from './browser-project-menu.mjs';
import {prepareViewTools} from './browser-view-tools.mjs';
import {watchMain} from '../preview/watch-main.mjs';
import {latestMainUrl, newDesignLabel, versionsUrl} from './browser-links.mjs';
import {clearWalkthroughFragment, readWalkthroughPose} from '../preview/walkthrough-link.mjs';

const settings = document.body.dataset;
const metrics = viewerPerformance(settings);
const toolbar = document.querySelector('#review-tools');
const notice = document.querySelector('#review-status');

function projectUrl(path, base = location.href) {
  const url = new URL(path, base);
  if (url.origin !== location.origin || url.username || url.password) throw Error('Expected a project asset on this host.');
  return url;
}

async function json(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw Error(detail?.error?.message || (typeof detail?.error === 'string' && detail.error) || 'The design service returned '+response.status+'.');
  }
  return response.json();
}

function updateVersionLinks(params) {
  const scope = params.get('scope');
  const current = new URL(location.href);
  const latest = document.querySelector('#latest-main');
  if (latest) latest.href = latestMainUrl(current, scope);
  const versions = document.querySelector('#project-versions[data-sync-room]');
  const {projectId, branch, projectRevision:revisionId} = settings;
  if (versions) versions.href = versionsUrl(current, {projectId, branch, revisionId}, scope);
}

function updateLatestMain(head) {
  const control = document.querySelector('#latest-main, #current-main');
  if (!head) {
    control?.remove();
    return;
  }
  const current = head === settings.projectRevision;
  const id = current ? 'current-main' : 'latest-main';
  if (control?.id === id) return;
  const next = document.createElement(current ? 'span' : 'a');
  next.id = id;
  if (current) {
    next.textContent = '✓ Latest main';
    next.setAttribute('role', 'status');
  } else {
    next.href = latestMainUrl(new URL(location.href), new URLSearchParams(location.search).get('scope'));
    next.setAttribute('aria-labelledby', 'view-latest');
    next.setAttribute('aria-describedby', 'design-update');
    next.innerHTML = newDesignLabel;
  }
  control?.remove();
  document.querySelector(current ? '.review-versions' : '#main-update').append(next);
}

function reviewWarning(message, error) {
  const warning = document.createElement('output');
  warning.textContent = message;
  warning.title = error.message;
  document.querySelector('#review-warnings').append(warning);
}

async function loadProjectReview() {
  const url = projectUrl(settings.reviewData);
  const descriptor = await json(url);
  if (descriptor.schemaVersion !== 1) throw Error('Unsupported project review format.');
  if (descriptor.fixturesUrl) {
    try { descriptor.fixtures = await json(projectUrl(descriptor.fixturesUrl, url)); }
    catch (error) { reviewWarning('Door and light controls unavailable.', error); }
  }
  if (descriptor.evidenceUrl) descriptor.evidenceUrl = projectUrl(descriptor.evidenceUrl, url).href;
  return descriptor;
}

function furnitureService(localAssets) {
  if (settings.member !== 'true' || !settings.layoutApi) return null;
  const endpoint = projectUrl(settings.layoutApi.replace(/\/?$/, '/'));
  const post = (command, body) => json(new URL(command, endpoint), {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body),
  });
  const native = settings.nativeLayout === 'true';
  return {
    editorId: settings.editorKey,
    allowImports: !native,
    load(revision) {
      const url = new URL('catalog', endpoint);
      url.searchParams.set('revision', revision);
      return json(url);
    },
    attach(item) {
      if (localAssets.has(item.asset.sha256)) return;
      const file = new Blob([JSON.stringify(item.document)],{type:'application/json'});
      localAssets.set(item.asset.sha256, URL.createObjectURL(file));
    },
    // Native copies validate and apply the typed changes in a single save.
    review: payload => native ? {commit:payload} : post('review', payload),
    save: receipt => post('save', receipt.commit),
    openSaved(result) { location.assign(savedLayoutLocation(location.href, result)); },
  };
}

function prepareToolbar() {
  for (const menu of toolbar.querySelectorAll('details')) {
    menu.name = 'house-review-menu';
    const contents = document.createElement('div');
    contents.className = 'house-menu-panel';
    const summary = menu.querySelector('summary'), focused = document.activeElement;
    while (summary.nextSibling) contents.append(summary.nextSibling);
    prepareMenuShortcut(menu, contents);
    menu.append(contents);
    if (contents.contains(focused)) focused.focus({preventScroll:true});
  }
}

async function start() {
  const menu = prepareProjectMenu();
  document.getElementById('open-renovation')?.addEventListener('click', async () => {
    const trigger = document.getElementById('project-menu-toggle');
    trigger.click();
    try {
      const {openRenovation} = await import('../preview/renovation.mjs');
      openRenovation(settings.projectId, {subscriptions:settings.directory === 'signed-in'});
    } catch (error) { reviewWarning('Renovation plan unavailable.', error); }
  });
  prepareSwitcher();
  const accountName = prepareAccountMenu();
  if (settings.directory === 'signed-in') restoreInvitation();
  const revisionId = settings.projectRevision, projectId = settings.projectId;
  if (settings.member === 'true' && settings.branch === 'main') watchMain(projectId, updateLatestMain);
  const saved = sharedCamera(revisionId);
  const output = projectUrl(settings.output);
  const metadata = settings.reviewData && loadProjectReview().catch(error => {
    reviewWarning('Review information unavailable.', error);
    return {};
  });
  const state = await json(new URL('scene.json?render='+RENDER_VERSION, output), privateViewOptions(privateViewKey(output.pathname)));
  metrics?.sceneReady();
  // The title block uses the selected scene, without waiting for extra review data.
  const counts = document.getElementById('house-counts');
  if (counts && Array.isArray(state.model.rooms) && Array.isArray(state.model.levels)) {
    const {rooms,levels} = state.model;
    counts.textContent = rooms.length+' room'+(rooms.length===1?'':'s')+' / '+levels.length+' level'+(levels.length===1?'':'s');
  }
  const reviewReady = metadata && metadata.then(descriptor => {
    projectReview(state, descriptor);
    if (!settings.directory && typeof descriptor.title === 'string' && descriptor.title.trim()) {
      document.querySelector('.project-name').textContent = descriptor.title;
      document.title = descriptor.title+' · turnkey.place';
    }
    return descriptor;
  });
  const localAssets = new Map(), service = furnitureService(localAssets);
  const published = new Set([
    ...(state.model.meshes ?? []).map(mesh => mesh.assetRevision),
    ...(state.roomContext ?? []).map(mesh => mesh.assetRevision),
    ...(state.catalog?.assets ?? []).map(asset => asset.sha256), ...Object.values(state.presentationAssets ?? {}),
  ].filter(Boolean).map(hash => hash.replace(/^sha256:/, '')));
  const assetBase = new URL('blobs/', output).href;
  let activeSearch = new URLSearchParams(location.search);
  function setLocation(params, {replace = false, preserveWalkthrough = false} = {}) {
    const next = reviewLocation(location.href, params, revisionId);
    if (!replace && !preserveWalkthrough) clearWalkthroughFragment(next);
    if (next.href !== location.href) {
      if (replace) history.replaceState(null, '', next);
      else history.pushState(null, '', next);
    }
    activeSearch = next.searchParams;
    updateVersionLinks(params);
  }
  function showView({navigation, restore, stage}) {
    prepareViewTools(review.host);
    setLocation(navigation.getParams(), {replace:true});
    window.addEventListener('popstate', () => {
      const params = new URLSearchParams(location.search);
      if (params.get('revision') === revisionId) {
        const pose = readWalkthroughPose(location.hash);
        // Earlier panel entries can hold an older pose from the same walk.
        const keepCamera = pose && stage?.isWalking && reviewPanelsChanged(activeSearch,params);
        activeSearch = params;
        updateVersionLinks(params);
        void restore(params, keepCamera ? undefined : pose);
        if (keepCamera) stage.updateWalkthroughLocation();
      }
      else location.reload();
    });
    notice.hidden = true;
    metrics?.firstView(review.host, stage, navigation, state);
  }
  const review = {
    navigationMenu:menu.navigationMenu,
    host: document.querySelector('#review-stage'), tools: toolbar, peerHost: document.querySelector('#review-people'), state, revisionId, projectId, branch:settings.branch,
    assetBase, assetUrl:hash => localAssets.get(hash) ?? (published.has(hash) || !service
      ? assetBase+hash+'?render='+RENDER_VERSION : '/api/projects/'+encodeURIComponent(projectId)+'/blobs/'+hash),
    fetchAsset:geometryFetcher(output, projectId, state),
    framingCache:saved ? undefined : createFramingCache(output, state),
    reviewReady, furnitureService:service, presenceApi:settings.presenceApi, reviewSessions:settings.roomsApi || false, accountName,
    onFirstView:showView, onLocation:setLocation, onMotionFrame:metrics?.onMotionFrame,
  };
  let app;
  try {
    app = await mountHouseReview(review);
  } catch (error) {
    if (error.code !== 'webgl_unavailable') throw error;
    await reviewReady;
    app = mountFallbackReview(review, settings.renderUrl && projectUrl(settings.renderUrl));
    showView(app);
  }
  if (settings.member !== 'true' && settings.directory !== 'signed-in' && settings.signIn) {
    const link = document.createElement('a');
    const signIn = projectUrl(settings.signIn);
    function updateDestination() {
      const back = new URL(location.href);
      back.searchParams.set('revision', revisionId);
      signIn.searchParams.set('returnTo', back.pathname+back.search);
      if (!settings.directory) signIn.searchParams.set('publicView', back.pathname+back.search);
      link.href = signIn.href;
    }
    updateDestination();
    link.addEventListener('click', updateDestination);
    if (settings.directory) rememberInvitation(link);
    link.textContent = 'Sign in'; link.setAttribute('aria-label', app.stage ? 'Sign in to arrange furniture' : 'Sign in');
    toolbar.append(link);
  }
  prepareToolbar();
  menu.connectTools(review.host);
  // A wall selected during loading may now have a project-specific alias.
  setLocation(app.navigation.getParams(), {replace:true});
  connectSharing({app,host:review.host,projectId,revisionId,saved});
  metrics?.toolsReady();
}

start().catch(error => {
  metrics?.failed();
  notice.textContent = 'Unable to open this design. '+error.message;
  notice.hidden = false;
});

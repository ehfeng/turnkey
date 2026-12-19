import {mountHouseReview, reviewLocation} from '../preview/house-review.mjs';
import {mountFallbackReview} from './browser-fallback.mjs';
import {projectReview, savedLayoutLocation} from './browser-review.mjs';
import {prepareSwitcher, rememberInvitation, restoreInvitation} from './browser-homes.mjs';
import {watchMain} from '../preview/watch-main.mjs';
import {latestMainUrl, versionsUrl} from './browser-links.mjs';

const settings = document.body.dataset;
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
  next.textContent = current ? '✓ Latest main' : 'Latest main';
  if (current) next.setAttribute('role', 'status');
  else next.href = latestMainUrl(new URL(location.href), new URLSearchParams(location.search).get('scope'));
  if (control) control.replaceWith(next);
  else document.querySelector('.house-project').append(next);
}

async function loadProjectReview() {
  if (!settings.reviewData) return {};
  const url = projectUrl(settings.reviewData);
  const descriptor = await json(url);
  if (descriptor.schemaVersion !== 1) throw Error('Unsupported project review format.');
  if (descriptor.fixturesUrl) descriptor.fixtures = await json(projectUrl(descriptor.fixturesUrl, url));
  if (descriptor.evidenceUrl) descriptor.evidenceUrl = projectUrl(descriptor.evidenceUrl, url).href;
  return descriptor;
}

function furnitureService(localAssets) {
  if (settings.member !== 'true' || !settings.layoutApi) return null;
  const endpoint = projectUrl(settings.layoutApi.replace(/\/?$/, '/'));
  const post = (command, body) => json(new URL(command, endpoint), {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body),
  });
  return {
    editorId: settings.editorKey,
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
    review: payload => post('review', payload),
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
    menu.append(contents);
    if (contents.contains(focused)) focused.focus({preventScroll:true});
  }
  toolbar.addEventListener('keydown', event => {
    const menu = event.target.closest('details[open]');
    if (menu && event.key === 'Escape') {
      menu.open = false;
      menu.querySelector('summary').focus();
      event.preventDefault();
    }
  });
  document.addEventListener('pointerdown', event => {
    const menu = toolbar.querySelector('details[open]');
    if (menu && !menu.contains(event.target)) menu.open = false;
  });
}

async function start() {
  prepareSwitcher();
  if (settings.directory === 'signed-in') restoreInvitation();
  const revisionId = settings.projectRevision, projectId = settings.projectId;
  const output = projectUrl(settings.output);
  const [state, descriptor] = await Promise.all([json(new URL('scene.json?render=4', output)),loadProjectReview()]);
  projectReview(state, descriptor);
  if (!settings.directory && typeof descriptor.title === 'string' && descriptor.title.trim()) {
    document.querySelector('.house-project h1').textContent = descriptor.title;
    document.title = descriptor.title+' · Turnkey';
  }
  const localAssets = new Map(), service = furnitureService(localAssets);
  const published = new Set([
    ...(state.model.meshes ?? []).map(mesh => mesh.assetRevision),
    ...(state.roomContext ?? []).map(mesh => mesh.assetRevision),
    ...(state.catalog?.assets ?? []).map(asset => asset.sha256), ...Object.values(state.presentationAssets ?? {}),
  ].filter(Boolean).map(hash => hash.replace(/^sha256:/, '')));
  const assetBase = new URL('blobs/', output).href;
  const review = {
    host: document.querySelector('#review-stage'), tools: toolbar, state, revisionId, projectId, branch:settings.branch,
    assetBase, assetUrl:hash => localAssets.get(hash) ?? (published.has(hash) || !service
      ? assetBase+hash+'?render=4' : '/api/projects/'+encodeURIComponent(projectId)+'/blobs/'+hash),
    evidenceUrl:descriptor.evidenceUrl, furnitureService:service, reviewSessions:settings.roomsApi || false,
    onLocation(params) {
      const next = reviewLocation(location.href, params, revisionId);
      if (next.href !== location.href) history.pushState(null, '', next);
      updateVersionLinks(params);
    },
  };
  let app;
  try {
    app = await mountHouseReview(review);
  } catch (error) {
    if (error.code !== 'webgl_unavailable') throw error;
    app = mountFallbackReview(review, settings.renderUrl && projectUrl(settings.renderUrl));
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
  history.replaceState(null, '', reviewLocation(location.href, app.navigation.getParams(), revisionId));
  updateVersionLinks(app.navigation.getParams());
  if (settings.member === 'true' && settings.branch === 'main') watchMain(projectId, updateLatestMain);
  window.addEventListener('popstate', () => {
    const params = new URLSearchParams(location.search);
    if (params.get('revision') === revisionId) {
      updateVersionLinks(params);
      void app.restore(params);
    }
    else location.reload();
  });
  notice.hidden = true;
}

start().catch(error => { notice.textContent = 'Unable to open this design. '+error.message; });

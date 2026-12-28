const WALKTHROUGH_PARAM = 'walkthrough';

const linkSelectors = new Set([
  'projectId', 'branch', 'projectBranch', 'designBranch', 'revision', 'version', 'projectRevision', 'designVersion',
  'checkpoint', 'projectCheckpoint', 'designCheckpoint', 'room', 'scope', 'floor', 'view', 'option', 'layout', 'assembly',
  'condition', 'compare', 'cutaway',
]);

function validPose({ position, target, zoom }) {
  const vector = value => Array.isArray(value) && value.length === 3 &&
    value.every(n => Number.isFinite(n) && Math.abs(n) <= 1e7);
  return vector(position) && vector(target) &&
    Math.hypot(...position.map((n, i) => n - target[i])) > 1e-6 &&
    Number.isFinite(zoom) && zoom > 0 && zoom <= 1000;
}

export function clearWalkthroughFragment(url) {
  const fields = new URLSearchParams(url.hash.slice(1));
  if (fields.has(WALKTHROUGH_PARAM)) {
    fields.delete(WALKTHROUGH_PARAM);
    url.hash = fields.toString();
  }
  return url;
}

export function readWalkthroughPose(fragment) {
  const encoded = new URLSearchParams(fragment.replace(/^#/, '')).getAll(WALKTHROUGH_PARAM);
  if (encoded.length !== 1 || encoded[0].length > 256) return null;
  let values;
  try { values = JSON.parse(encoded[0]); } catch { return null; }
  if (!Array.isArray(values) || values.length !== 7) return null;
  const pose = { position: values.slice(0, 3), target: values.slice(3, 6), zoom: values[6] };
  return validPose(pose) ? pose : null;
}

function acceptsWalkthroughFragment(hash) {
  return [...new URLSearchParams(hash.slice(1)).keys()].every(key => key === WALKTHROUGH_PARAM);
}

export function canTrackWalkthroughLocation() {
  return window.top === window && window.origin !== 'null' && acceptsWalkthroughFragment(location.hash);
}

export function setWalkthroughPose(url, pose) {
  if (!pose || !validPose(pose)) return null;
  // Invitations and anchors already have their own URL semantics.
  if (!acceptsWalkthroughFragment(url.hash)) return null;
  url.hash = new URLSearchParams({
    [WALKTHROUGH_PARAM]: JSON.stringify([...pose.position, ...pose.target, pose.zoom]),
  });
  return url;
}

export function trackWalkthroughLocation(readLocation) {
  // Keep the latest pose without a history write for each camera frame.
  const interval = 500;
  let timer, lastWrite = -Infinity;
  function write() {
    timer = undefined;
    if (!canTrackWalkthroughLocation()) return;
    const next = readLocation(new URL(location.href));
    if (!next || next.href === location.href) return;
    lastWrite = performance.now();
    try { history.replaceState(history.state, '', next); }
    catch (error) { if (error.name !== 'SecurityError') throw error; }
  }
  return {
    update() {
      if (timer !== undefined || !canTrackWalkthroughLocation()) return;
      const delay = interval - (performance.now() - lastWrite);
      if (delay <= 0) write();
      else timer = setTimeout(write, delay);
    },
    cancel() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

export function writeWalkthroughLink(base, pose) {
  const url = new URL(base);
  url.username = url.password = url.hash = '';
  for (const key of new Set(url.searchParams.keys())) {
    if (!linkSelectors.has(key)) url.searchParams.delete(key);
  }
  return setWalkthroughPose(url, pose);
}

function showCopyDialog(document, link, subject) {
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-label', 'Copy ' + subject + ' link');
  const field = document.createElement('input');
  field.setAttribute('aria-label', subject[0].toUpperCase() + subject.slice(1) + ' link');
  field.readOnly = true;
  field.value = link;
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = 'Done';
  close.addEventListener('click', () => dialog.close());
  dialog.append(field, close);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  (document.fullscreenElement ?? document.body).append(dialog);
  dialog.showModal();
  field.select();
}

export function createWalkthroughLinkButton(getLink) {
  return createCopyLinkButton('walkthrough', getLink);
}

export function createCopyLinkButton(subject, getLink) {
  const button = document.createElement('button');
  const label = 'Copy ' + subject + ' link';
  button.type = 'button';
  button.hidden = true;
  button.textContent = label;
  button.setAttribute('aria-live', 'polite');
  let resetLabel;
  button.addEventListener('click', async () => {
    const link = getLink()?.href;
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      clearTimeout(resetLabel);
      button.textContent = 'Link copied';
      resetLabel = setTimeout(() => { button.textContent = label; }, 1800);
    } catch {
      if (button.isConnected && !button.hidden) showCopyDialog(button.ownerDocument, link, subject);
    }
  });
  return button;
}

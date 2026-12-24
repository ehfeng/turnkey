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
  if (new URLSearchParams(url.hash.slice(1)).has(WALKTHROUGH_PARAM)) url.hash = '';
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

export function writeWalkthroughLink(base, pose) {
  if (!pose || !validPose(pose)) return null;
  const url = new URL(base);
  url.username = url.password = '';
  for (const key of new Set(url.searchParams.keys())) {
    if (!linkSelectors.has(key)) url.searchParams.delete(key);
  }
  url.hash = new URLSearchParams({
    [WALKTHROUGH_PARAM]: JSON.stringify([...pose.position, ...pose.target, pose.zoom]),
  });
  return url;
}

function showCopyDialog(document, link) {
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-label', 'Copy walkthrough link');
  const field = document.createElement('input');
  field.setAttribute('aria-label', 'Walkthrough link');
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
  const button = document.createElement('button');
  const label = 'Copy walkthrough link';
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
      if (button.isConnected && !button.hidden) showCopyDialog(button.ownerDocument, link);
    }
  });
  return button;
}

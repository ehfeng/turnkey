import {rememberInvitation} from './browser-homes.mjs';
import {readWalkthroughPose,writeWalkthroughLink} from '../preview/walkthrough-link.mjs';

for (const link of document.querySelectorAll('a[href^="/auth/google?"]')) rememberInvitation(link);

for (const button of document.querySelectorAll('[data-copy]')) {
  const target = document.getElementById(button.dataset.copy);
  const label = button.textContent;
  let timer;
  button.setAttribute('aria-live', 'polite');
  button.addEventListener('click', async () => {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(target.textContent);
      button.textContent = 'Copied';
    } catch {
      getSelection()?.selectAllChildren(target);
      button.textContent = 'Copy manually';
    }
    timer = setTimeout(() => { button.textContent = label; }, 2200);
  });
}

async function prepareDemo(demo) {
  const projectView = demo.hasAttribute('data-public-project') ? new URLSearchParams(location.search) : null;
  const link = demo.querySelector('.project-link');
  const copy = demo.querySelector('.copy-project');
  const poster = demo.querySelector('.project-poster, .scene img');
  const host = demo.querySelector('.sample-viewer, #review-stage');
  const status = demo.querySelector('[role="status"]');
  const layouts = demo.querySelectorAll('[data-layout]');
  let room, layout = projectView?.get('layout') === 'table-for-eight' ? 1 : 0;

  // Keep the homepage URL untouched. Share only the public viewer's choices,
  // never project IDs, login parameters or an invitation from another page.
  function shareView(params) {
    const query = new URLSearchParams();
    if (layout) query.set('layout', 'table-for-eight');
    const scope = params?.get('scope');
    if (scope && scope !== 'house') query.set('scope', scope);
    if (params?.get('view') === 'plan') query.set('view', 'plan');
    const suffix = query.size ? '?' + query : '';
    if (link) link.search = suffix;
    if (projectView) {
      const walk = !room && readWalkthroughPose(location.hash) ? location.hash : '';
      history.replaceState(null, '', location.pathname + suffix + walk);
    }
  }

  const walkthroughLink = projectView && ((levelId, pose) => {
    const url = new URL(location.pathname, location.href);
    if (layout) url.searchParams.set('layout', 'table-for-eight');
    url.searchParams.set('scope', 'level/'+levelId);
    return writeWalkthroughLink(url, pose);
  });

  // A cached /demo/apartment page can outlive the script it was built
  // with. Its two layout buttons have labels but no description or action.
  const description = () => layouts[layout].dataset.description ?? layouts[layout].textContent.trim();

  function showPoster() {
    poster.src = layout ? '/app/living-room-b.jpg' : '/app/living-room.jpg';
    poster.alt = 'Mallorn House wraps three levels and a winding stair around an ancient tree. ' + description();
    poster.hidden = false;
  }

  function fallback() {
    room?.dispose();
    room = null;
    host.inert = true;
    host.replaceChildren();
    showPoster();
  }

  // Both layouts also work as stills without WebGL or on a slow connection.
  const swapLayout = demo.querySelector('[data-swap-layout], [data-move-sofa]');
  swapLayout?.addEventListener('click', () => {
    const alternate = layouts[1-layout];
    alternate.click();
    alternate.focus({preventScroll:true});
    alternate.scrollIntoView({block:'nearest'});
  });
  function selectLayout(button) {
    layout = Number(button.dataset.layout);
    if (copy) copy.search = '?template=mallorn-house&layout=' + (layout ? 'table-for-eight' : 'fireside');
    for (const option of layouts)
      option.setAttribute('aria-pressed', String(option === button));
    if (room) room.setLayout(layout);
    else {
      showPoster();
      shareView(projectView && new URLSearchParams(location.search));
    }
    if (swapLayout) swapLayout.textContent = button.dataset.action ?? layouts[1-layout].textContent.trim();
    if (status) status.textContent = description();
  }
  for (const button of layouts) button.addEventListener('click', () => selectLayout(button));
  if (layout) selectLayout(layouts[layout]);
  demo.querySelector('.switch').hidden = false;
  if (!projectView && !window.WebGL2RenderingContext) return;

  try {
    const [{mountRoom}, response] = await Promise.all([
      import('./public-room.mjs'), fetch('/app/sample-apartment.json'),
    ]);
    if (!response.ok) return;
    // Cached pages without the project link keep the full toolbar.
    room = await mountRoom(host, await response.json(), layout, {projectView, compactTools:!!link, onChange:shareView, walkthroughLink});
    await room.setLayout(layout);
    host.inert = false;
    poster.hidden = true;
    host.querySelector('canvas')?.addEventListener('webglcontextlost', fallback, {once:true});
    if (projectView) window.addEventListener('popstate', () => {
      if (!room) return;
      const params = new URLSearchParams(location.search);
      if ((params.get('layout') === 'table-for-eight' ? 1 : 0) !== layout) location.reload();
      else void room.restoreProjectView(params);
    });
  } catch {
    fallback();
  }
}

const demo = document.querySelector('#demo, [data-public-project]');
if (demo) prepareDemo(demo);

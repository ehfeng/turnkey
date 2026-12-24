import {rememberInvitation} from './browser-homes.mjs';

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
  const poster = demo.querySelector('img');
  const host = demo.querySelector('.sample-viewer');
  const status = demo.querySelector('[role="status"]');
  const layouts = ['Sofa facing the hearth.', 'Sofa under the window.'];
  let room, layout = 0;

  function showPoster() {
    poster.src = layout ? '/app/living-room-b.jpg' : '/app/living-room.jpg';
    poster.alt = 'Elven treehouse with a loft and lookout deck. ' + layouts[layout];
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
  const moveSofa = demo.querySelector('[data-move-sofa]');
  moveSofa.addEventListener('click', () => {
    const alternate = demo.querySelector('[data-layout][aria-pressed="false"]');
    alternate.click();
    alternate.focus({preventScroll:true});
    alternate.scrollIntoView({block:'nearest'});
  });
  for (const button of demo.querySelectorAll('[data-layout]')) {
    button.addEventListener('click', () => {
      layout = Number(button.dataset.layout);
      for (const option of demo.querySelectorAll('[data-layout]'))
        option.setAttribute('aria-pressed', String(option === button));
      if (room) room.setLayout(layout);
      else showPoster();
      moveSofa.textContent = layout ? 'Put it back' : 'Move the sofa';
      status.textContent = layouts[layout];
    });
  }
  demo.querySelector('.switch').hidden = false;
  if (!window.WebGL2RenderingContext) return;

  try {
    const [{mountRoom}, response] = await Promise.all([
      import('./public-room.mjs'), fetch('/app/sample-apartment.json'),
    ]);
    if (!response.ok) return;
    room = await mountRoom(host, await response.json(), layout);
    await room.setLayout(layout);
    host.inert = false;
    poster.hidden = true;
    host.querySelector('canvas').addEventListener('webglcontextlost', fallback, {once:true});
  } catch {
    fallback();
  }
}

const demo = document.getElementById('demo');
if (demo) prepareDemo(demo);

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
  const layouts = demo.querySelectorAll('[data-layout]');
  let room, layout = 0;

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
  swapLayout.addEventListener('click', () => {
    const alternate = layouts[1-layout];
    alternate.click();
    alternate.focus({preventScroll:true});
    alternate.scrollIntoView({block:'nearest'});
  });
  for (const button of layouts) {
    button.addEventListener('click', () => {
      layout = Number(button.dataset.layout);
      for (const option of layouts)
        option.setAttribute('aria-pressed', String(option === button));
      if (room) room.setLayout(layout);
      else showPoster();
      swapLayout.textContent = button.dataset.action ?? layouts[1-layout].textContent.trim();
      status.textContent = description();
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

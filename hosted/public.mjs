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
  const poster = demo.querySelector('img'), canvas = demo.querySelector('canvas');
  const views = demo.querySelector('[aria-label="View"]');
  const status = demo.querySelector('[role="status"]');
  const reset = demo.querySelector('.reset');
  const title = demo.querySelector('.drawing-title');
  const layouts = ['Sofa below the art, chair by the window.', 'Sofa by the window, chair below the art.'];
  let room, layout = 0;

  function showPoster() {
    room = null;
    demo.classList.remove('plan');
    title.textContent = 'Axonometric';
    canvas.hidden = views.hidden = reset.hidden = true;
    poster.hidden = false;
    poster.src = layout ? '/app/living-room-b.jpg' : '/app/living-room.jpg';
    poster.alt = 'Sample 3D living room. ' + layouts[layout];
  }

  function select(group, value) {
    for (const option of demo.querySelectorAll('[data-' + group + ']')) {
      option.setAttribute('aria-pressed', String(option.dataset[group] === value));
    }
  }

  function view(plan) {
    select('view', plan ? 'plan' : '3d');
    canvas.tabIndex = plan ? -1 : 0;
    canvas.setAttribute('aria-label', plan ? 'Living room floor plan' : '3D living room. Drag or use arrow keys to rotate.');
    demo.classList.toggle('plan', plan);
    title.textContent = plan ? 'Floor plan' : 'Axonometric';
  }

  // Both layouts also work as stills without WebGL or on a slow connection.
  document.querySelector('a[href="#demo"]').addEventListener('click', event => {
    event.preventDefault();
    const alternate = demo.querySelector('[data-layout][aria-pressed="false"]');
    alternate.click();
    alternate.focus({preventScroll:true});
    demo.querySelector('.drawing').scrollIntoView({block:'nearest'});
  });
  for (const button of demo.querySelectorAll('[data-layout]')) {
    button.addEventListener('click', () => {
      layout = Number(button.dataset.layout);
      select('layout', button.dataset.layout);
      if (room) room.setLayout(layout);
      else showPoster();
      status.textContent = layouts[layout];
    });
  }
  reset.hidden = true;
  demo.querySelector('.demo-tools').hidden = false;
  try {
    if (!window.WebGL2RenderingContext) return;
    const {mountRoom} = await import('./public-room.mjs');
    room = mountRoom(canvas);
    if (layout) room.setLayout(layout);
  } catch {
    showPoster();
    return;
  }
  poster.hidden = true;
  canvas.hidden = views.hidden = reset.hidden = false;
  for (const button of views.querySelectorAll('button')) {
    button.addEventListener('click', () => {
      const plan = button.dataset.view === 'plan';
      room.setPlan(plan);
      view(plan);
    });
  }
  reset.addEventListener('click', () => {
    room.reset();
    view(false);
  });
  canvas.addEventListener('webglcontextlost', showPoster);
}

const demo = document.getElementById('demo');
if (demo) prepareDemo(demo);

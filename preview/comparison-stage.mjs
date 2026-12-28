import {createProjectStage} from './project-stage.mjs';
import {keyHint, learnShortcut, shortcutHelp, shortcutKeys} from './keyboard-hints.mjs';

const shortcuts = ['camera.pan', 'camera.orbit', 'camera.zoom', 'camera.fit'];
const arrows = {ArrowLeft:[-1,0], ArrowRight:[1,0], ArrowUp:[0,1], ArrowDown:[0,-1]};

function enableCameraKeys(canvas, stage, reset) {
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-keyshortcuts', shortcuts.map(id => shortcutKeys(id)).join(' '));
  shortcutHelp(canvas, shortcuts);
  const hints = document.createElement('span');
  hints.className = 'tk-orbit-hint tk-hint-group';
  Object.assign(hints.style, {bottom:'.5rem', right:'.65rem', width:'fit-content', pointerEvents:'none'});
  for (const id of shortcuts) hints.append(keyHint(id), ' ');
  canvas.after(hints);
  canvas.onkeydown = event => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    const previous = JSON.stringify(stage.readPose());
    let action;
    if (Object.hasOwn(arrows, event.key)) {
      const [x,y] = arrows[event.key];
      action = event.shiftKey ? 'camera.orbit' : 'camera.pan';
      if (event.shiftKey) stage.orbit(5*x, 5*y);
      else stage.pan(-10*x, 10*y);
    } else if (['+', '=', '-'].includes(event.key)) {
      action = 'camera.zoom';
      stage.zoom(event.key === '-' ? 1/1.15 : 1.15);
    } else if (event.key === 'Home' && !event.shiftKey && !event.repeat) {
      action = 'camera.fit';
      reset();
    } else return;
    event.preventDefault();
    if (previous !== JSON.stringify(stage.readPose())) learnShortcut(action);
  };
}

// A single camera, renderer and canvas survive every switch. The scene
// reconciler reuses unchanged geometry from the previous saved version.
export async function mountComparisonStage(host, states, roomId, {signal} = {}) {
  signal?.throwIfAborted();
  if (!Array.isArray(states) || states.length !== 2 ||
      states.some(state => !state?.model?.rooms?.some(room => !roomId || room.id === roomId))) {
    throw Error('Choose two saved designs that include this view.');
  }
  const viewport = document.createElement('div');
  Object.assign(viewport.style, {position:'relative', width:'100%', height:'100%'});
  host.append(viewport);
  let stage, canvas, disposed = false, generation = 0;
  function dispose() {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener('abort', dispose);
    if (canvas) canvas.onkeydown = null;
    // Removing first lets the stage release the WebGL context immediately.
    viewport.remove();
    stage?.dispose();
  }
  function reset() {
    if (!disposed) stage.fit(roomId);
  }
  async function select(index) {
    if (disposed) return;
    if (index !== 0 && index !== 1) throw RangeError('Choose design A or B.');
    const request = ++generation;
    const isCurrent = () => !disposed && generation === request;
    await stage.update(states[index], roomId, {fitView:request === 1, showShell:false, isCurrent});
    if (!isCurrent()) return;
    if (!stage.status().complete) throw Error('This comparison needs geometry outside the card.');
    canvas.setAttribute('aria-label', '3D design ' + (index ? 'B' : 'A') +
      '. Drag to orbit, right-drag to pan and scroll or pinch to zoom. Use arrows to pan, Shift and arrows to orbit, plus or minus to zoom and Home to fit.');
  }
  try {
    // Only the supplied typed geometry is available in a read-only embed.
    stage = createProjectStage(viewport, {authored:true, fetchAsset:() => ({ok:false})});
    canvas = viewport.querySelector('canvas');
    Object.assign(canvas.style, {display:'block', width:'100%', height:'100%', outlineOffset:'-3px'});
    enableCameraKeys(canvas, stage, reset);
    signal?.addEventListener('abort', dispose, {once:true});
    await select(0);
    signal?.throwIfAborted();
    return {select, reset, dispose};
  } catch (error) {
    dispose();
    throw error;
  }
}

import {createProjectStage, projectStageFov} from './project-stage.mjs';
import {comparisonWallPose} from './comparison-wall-pose.mjs';
import {keyHint, learnShortcut, shortcutHelp, shortcutKeys} from './keyboard-hints.mjs';
import {normalizedPose} from '../shared/saved-view.mjs';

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

// Render both inline images offscreen with one short-lived WebGL context.
// The detached canvas can never capture scrolling, touch or keyboard input.
export async function renderComparisonStills(states, roomId, {signal, pose} = {}) {
  const stage = await mountComparisonStage(null, states, roomId, {signal, pose});
  function capture() {
    signal?.throwIfAborted();
    if (stage.canvas.getContext('webgl2')?.isContextLost() !== false) throw Error('Preview renderer unavailable.');
    return stage.canvas.toDataURL();
  }
  try {
    const first = capture();
    await stage.select(1);
    return {images:[first, capture()], pose:stage.readPose()};
  } finally {
    stage.dispose();
  }
}

// A single camera, renderer and canvas survive every switch. The scene
// reconciler reuses unchanged geometry from the previous saved version.
export async function mountComparisonStage(host, states, roomId, {signal, selected = 0, pose} = {}) {
  signal?.throwIfAborted();
  if (!Array.isArray(states) || states.length !== 2 ||
      states.some(state => !state?.model?.rooms?.some(room => !roomId || room.id === roomId))) {
    throw Error('Choose two saved designs that include this view.');
  }
  const fittedPose = comparisonWallPose(states, roomId, projectStageFov);
  const initialPose = normalizedPose(pose) ?? fittedPose;
  const viewport = document.createElement('div');
  Object.assign(viewport.style, {position:'relative', width:'100%', height:'100%'});
  host?.append(viewport);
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
    if (disposed) return;
    if (fittedPose) stage.applyPose(fittedPose);
    else stage.fit(roomId);
  }
  async function select(index) {
    if (disposed) return;
    if (index !== 0 && index !== 1) throw RangeError('Choose design A or B.');
    const request = ++generation;
    const isCurrent = () => !disposed && generation === request;
    await stage.update(states[index], roomId, {fitView:request === 1 && !initialPose, showShell:false, isCurrent});
    if (!isCurrent()) return;
    if (!stage.status().complete) throw Error('This comparison needs geometry outside the card.');
    if (request === 1 && initialPose) stage.applyPose(initialPose);
    if (!host) return stage.finishStill();
    canvas.setAttribute('aria-label', '3D design ' + (index ? 'B' : 'A') +
      '. Drag to orbit, right-drag to pan and scroll or pinch to zoom. Use arrows to pan, Shift and arrows to orbit, plus or minus to zoom and Home to fit.');
  }
  try {
    // Only the supplied typed geometry is available in a read-only embed.
    stage = createProjectStage(viewport, {authored:true, fetchAsset:() => ({ok:false}),
      fitShortEdge:true, still:!host, offscreenSize:host ? undefined : {width:960,height:640}});
    canvas = viewport.querySelector('canvas');
    Object.assign(canvas.style, {display:'block', width:'100%', height:'100%', outlineOffset:'-3px'});
    if (host) enableCameraKeys(canvas, stage, reset);
    signal?.addEventListener('abort', dispose, {once:true});
    await select(selected);
    signal?.throwIfAborted();
    return {canvas, select, reset, readPose:stage.readPose, onFrame:stage.onFrame, dispose};
  } catch (error) {
    dispose();
    throw error;
  }
}

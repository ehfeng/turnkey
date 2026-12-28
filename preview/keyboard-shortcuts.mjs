// One entry per action, shared across viewers. Check docs/keyboard-shortcuts.md
// before assigning a key. A scope names the focus or mode that owns the keys.
const shortcut = (scope, keys, label) => ({ scope, keys, label });
export const shortcuts = {
  'menu.close': shortcut('menu', 'Escape', 'Close menu'),
  'share.close': shortcut('share dialog', 'Escape', 'Close sharing'),
  'navigation.up': shortcut('review', 'Escape', 'Go up one level'),
  'measurement.cancel': shortcut('measuring', 'Escape', 'Cancel measurement'),
  'walk.cancel': shortcut('walk picker', 'Escape', 'Cancel walk selection'),
  'walk.exit': shortcut('walkthrough', 'Escape', 'Exit walkthrough'),
  'walk.move': shortcut('walkthrough', 'W S', 'Walk'),
  'walk.strafe': shortcut('walkthrough', 'A D', 'Strafe'),
  'walk.turn': shortcut('walkthrough', 'ArrowLeft ArrowRight', 'Turn'),
  'walk.tilt': shortcut('walkthrough', 'ArrowUp ArrowDown', 'Tilt'),
  'plan.open': shortcut('plan room', 'Enter', 'Open room'),
  'wall.select': shortcut('wall fixture', 'Enter', 'Select fixture'),
  'camera.pan': shortcut('camera', 'Arrows', 'Pan'),
  'camera.orbit': shortcut('camera', 'Shift+Arrows', 'Orbit'),
  'camera.zoom': { ...shortcut('camera', 'Plus Minus', 'Zoom'), aliases: ['='] },
  'camera.fit': shortcut('camera', 'Home', 'Fit view'),
  'comparison.done': shortcut('embedded comparison camera', 'Escape', 'Finish exploring'),
  'dollhouse.orbit': shortcut('dollhouse', 'ArrowLeft ArrowRight ArrowUp ArrowDown', 'Orbit'),
  'fullscreen.exit': shortcut('browser fullscreen', 'Escape', 'Exit full screen'),
  'renovation.close': shortcut('renovation plan', 'Escape', 'Close plan'),
  'renovation.detail-close': shortcut('renovation detail', 'Escape', 'Close details'),
  'history.close': shortcut('design history', 'Escape', 'Close history'),
  'gallery.browse': shortcut('gallery', 'ArrowLeft ArrowRight', 'Browse photos'),
  'gallery.close': shortcut('gallery', 'Escape', 'Close'),
  'panorama.look': shortcut('panorama', 'Arrows', 'Look around'),
  'review.close': shortcut('review panel', 'Escape', 'Close review'),
  'review.photo-close': shortcut('review photo', 'Escape', 'Close photo'),
  'workspace.comparison-close': shortcut('comparison dialog', 'Escape', 'Close comparison'),
  'workspace.comparison-flip': shortcut('comparison switch', 'Space', 'Switch between A and B'),
  'workspace.review-close': shortcut('review dialog', 'Escape', 'Close review'),
  'boards.image-close': shortcut('board image', 'Escape', 'Close image'),
  'boards.open-room': shortcut('board room', 'Enter Space', 'Open room board'),
  'schematic.rotate': shortcut('schematic', 'Arrows', 'Rotate'),
  'schematic.zoom': { ...shortcut('schematic', 'Plus Minus', 'Zoom'), aliases: ['='] },
  'schematic.reset': shortcut('schematic', 'Home', 'Reset view'),
  'furniture.undo': shortcut('furniture', 'Mod+Z', 'Undo'),
  'furniture.redo': shortcut('furniture', 'Mod+Shift+Z', 'Redo'),
  'furniture.nudge': shortcut('furniture', 'Arrows', 'Nudge'),
  'furniture.fine': shortcut('furniture', 'Shift+Arrows', 'Fine nudge'),
  'furniture.rotate': shortcut('furniture', 'R', 'Turn 15°'),
  'furniture.reverse': shortcut('furniture', 'Shift+R', 'Reverse'),
  'furniture.snap': shortcut('placement', 'Shift', 'Snap 15°'),
  'furniture.cancel': shortcut('placement', 'Escape', 'Cancel'),
};

// Spaces separate alternatives and plus signs join the keys in a chord.
export function shortcutKeys(id, apple = /Mac|iPhone|iPad|iPod/.test(globalThis.navigator?.platform)) {
  return shortcuts[id].keys.split(' ').flatMap(chord => {
    const key = chord.replace('Mod', apple ? 'Meta' : 'Control').replace('Plus', '+').replace('Minus', '-');
    return key.endsWith('Arrows')
      ? ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].map(arrow => key.replace('Arrows', arrow))
      : [key];
  }).join(' ');
}

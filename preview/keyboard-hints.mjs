import { keyboardHintStyles } from './keyboard-hint-styles.mjs';
import { shortcuts, shortcutKeys } from './keyboard-shortcuts.mjs';
export { shortcutKeys };

// Single, unmodified commands such as dismissing a menu or opening a room.
export function matchesPlainKey(event, key) {
  return event.key === key && !event.defaultPrevented && !event.repeat && !event.isComposing &&
    !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
}

const preference = 'turnkey:keyboard-hints:v1';
// Separate embed bundles can share the same document and its event handlers.
const stateKey = Symbol.for(preference);
let learned;

// Only store action ids and their bindings. Changing a binding teaches it again.
function readPreference() {
  try {
    const saved = JSON.parse(localStorage.getItem(preference));
    learned.clear();
    for (const [id, action] of Object.entries(shortcuts)) {
      if (saved?.[id] === action.keys) learned.add(id);
    }
  } catch { /* Opaque preview frames and blocked storage use in-memory state. */ }
}

function syncHints() {
  document.documentElement.toggleAttribute('data-tk-learned', learned.size > 0);
  for (const hint of document.querySelectorAll('[data-tk-shortcut]')) {
    hint.toggleAttribute('data-learned', learned.has(hint.dataset.tkShortcut));
  }
}

function savePreference() {
  try {
    const saved = Object.fromEntries([...learned].map(id => [id, shortcuts[id].keys]));
    localStorage.setItem(preference, JSON.stringify(saved));
  } catch { /* The current page still remembers. */ }
  syncHints();
}

function fade(hint) {
  if (!hint.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const rect = hint.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  // Animate a copy so the original control can disappear or be reused immediately.
  // Keep siblings from flowing underneath the fading copy during its brief lift.
  hint.setAttribute('data-fading','');
  const ghost = hint.cloneNode(true);
  ghost.removeAttribute('data-tk-shortcut');
  ghost.classList.add('tk-key-ghost');
  Object.assign(ghost.style, {left:rect.left+'px', top:rect.top+'px', color:getComputedStyle(hint).color});
  const dialog = hint.closest('dialog[open]');
  (dialog || document.fullscreenElement || document.body).append(ghost);
  const motion = ghost.animate([
    {transform:'none',opacity:1},
    {transform:'translateY(2px) scale(.88)',opacity:1,offset:.21},
    {transform:'translateY(-4px) scale(1.06)',opacity:1,offset:.43},
    {transform:'translateY(-17px) scale(.72)',opacity:0,filter:'blur(3px)'},
  ], {duration:440,easing:'ease-out'});
  const cancel = () => motion.cancel();
  dialog?.addEventListener('close', cancel, { once: true });
  motion.onfinish = motion.oncancel = () => {
    dialog?.removeEventListener('close', cancel);
    ghost.remove();
    hint.removeAttribute('data-fading');
  };
}

// Call only on the keyboard path, once the command succeeds. Escape and arrows
// have several owners, so a document-level keydown cannot infer what was learned.
export function learnShortcut(id) {
  if (!learned || learned.has(id)) return;
  if (!Object.hasOwn(shortcuts, id)) throw Error('Unknown keyboard shortcut: '+id);
  for (const hint of document.querySelectorAll('[data-tk-shortcut="'+id+'"]')) fade(hint);
  learned.add(id);
  savePreference();
}

export function createShowHintsButton() {
  install();
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'tk-show-hints';
  button.textContent = 'Show hints';
  button.addEventListener('click', () => {
    learned.clear();
    savePreference();
  });
  return button;
}

function install() {
  if (learned) return;
  learned = document[stateKey];
  if (learned) return;
  learned = document[stateKey] = new Set();
  if (!document.querySelector('#tk-keyboard-hints, #tk-preview-styles')) {
    const style = document.createElement('style');
    style.id = 'tk-keyboard-hints';
    style.textContent = keyboardHintStyles;
    document.head.append(style);
  }
  readPreference();
  syncHints();
  window.addEventListener('storage', event => {
    if (event.key === preference || event.key === null) {
      readPreference();
      syncHints();
    }
  });
  installReminders();

  // Browsers don't report attached keyboards. Start with desktop-style input,
  // and let hardware key use on a touch device reveal hints for this page.
  const pointer = matchMedia('(hover: hover) and (pointer: fine)');
  const root = document.documentElement;
  const sync = () => root.toggleAttribute('data-tk-keyboard', pointer.matches);
  sync();
  pointer.addEventListener('change', sync);
  function detect(event) {
    if (!event.isTrusted || event.isComposing || !event.code || event.key === 'Unidentified') return;
    if (event.target.closest?.('input, textarea, [contenteditable]') &&
        !event.metaKey && !event.ctrlKey && !event.altKey && !['Tab', 'Escape'].includes(event.key)) return;
    root.toggleAttribute('data-tk-keyboard', true);
    pointer.removeEventListener('change', sync);
    window.removeEventListener('keydown', detect, true);
  }
  window.addEventListener('keydown', detect, true);
}

const labels = { Escape: 'Esc', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Plus: '+', Minus: '−' };
const keyName = key => key === 'Mod' ? (/Mac|iPhone|iPad|iPod/.test(navigator.platform) ? '⌘' : 'Ctrl') : labels[key] ?? key;

export function keyHint(id, label = shortcuts[id].label) {
  install();
  const hint = document.createElement('span');
  hint.className = 'tk-key-hint';
  hint.dataset.tkShortcut = id;
  hint.toggleAttribute('data-learned', learned.has(id));
  hint.setAttribute('aria-hidden', 'true');
  for (const chord of shortcuts[id].keys.split(' ')) {
    for (const [index, key] of chord.split('+').entries()) {
      if (index) hint.append('+');
      const cap = document.createElement('kbd');
      cap.textContent = keyName(key);
      hint.append(cap);
    }
  }
  if (label) {
    const text = document.createElement('span');
    text.textContent = label;
    hint.append(text);
  }
  return hint;
}

export function addShortcut(control, id) {
  control.setAttribute('aria-keyshortcuts', shortcutKeys(id));
  control.classList.add('tk-key-owner');
  control.append(keyHint(id, ''));
}

// An inactive command loses its key and its reminder. A learned command keeps both.
export function setShortcutActive(control, active) {
  const hint = control.querySelector(':scope > .tk-key-hint');
  if (!hint) return;
  hint.hidden = !active;
  if (active) control.setAttribute('aria-keyshortcuts', shortcutKeys(hint.dataset.tkShortcut));
  else control.removeAttribute('aria-keyshortcuts');
}

export function addDialogShortcut(dialog, close, id) {
  addShortcut(close, id);
  // Browser or programmatic close requests can also dispatch cancel.
  let escape = false;
  dialog.addEventListener('keydown', event => {
    escape = event.isTrusted && event.key === shortcutKeys(id) && !event.defaultPrevented && !event.isComposing;
  });
  dialog.addEventListener('keyup', () => { escape = false; });
  dialog.addEventListener('cancel', event => {
    if (!escape || !event.isTrusted) return;
    escape = false;
    // A dialog can prevent cancel, or call close() itself during cancel.
    // Capture the closing transition even if the user immediately reopens it.
    const closing = e => { if (e.newState === 'closed') learnShortcut(id); };
    dialog.addEventListener('beforetoggle', closing, {once:true});
    setTimeout(() => {
      dialog.removeEventListener('beforetoggle', closing);
      if (!dialog.open) learnShortcut(id);
    }, 0);
  }, true);
}

// Contextual commands (canvas, selection, menu) share one reminder target.
export function shortcutHelp(element, ids) {
  install();
  if (ids.length) element.dataset.tkHelp = ids.join(' ');
  else delete element.dataset.tkHelp;
}

function installReminders() {
  let timer, tip, owner;
  function hide() {
    clearTimeout(timer);
    tip?.remove();
    tip = owner = null;
  }
  function show(element) {
    if (!element.isConnected || !element.getClientRects().length) return;
    if (element.matches(':disabled, details:not([open]) > summary')) return;
    const direct = element.querySelector(':scope.tk-key-owner > [data-tk-shortcut]:not([hidden])');
    const ids = element.dataset.tkHelp?.split(' ') ?? [];
    if (direct) ids.unshift(direct.dataset.tkShortcut);
    const lines = ids.filter(id => learned.has(id)).map(id => {
      const {keys, label} = shortcuts[id];
      const caps = keys.split(' ').map(chord => chord.split('+').map(keyName).join(' + '));
      return label+'  ·  '+caps.join(' ');
    });
    if (!lines.length) return;
    tip = document.createElement('div');
    tip.className = 'tk-shortcut-tip';
    tip.setAttribute('role','tooltip');
    tip.textContent = lines.join('\n');
    (element.closest('dialog[open]') || document.fullscreenElement || document.body).append(tip);
    const r = element.getBoundingClientRect();
    const x = r.left + (r.width-tip.offsetWidth)/2;
    const y = r.top-tip.offsetHeight-6;
    tip.style.left = Math.max(6, Math.min(x, innerWidth-tip.offsetWidth-6))+'px';
    tip.style.top = Math.max(6, y >= 6 ? y : Math.min(r.bottom+6,innerHeight-tip.offsetHeight-6))+'px';
  }
  function schedule(event) {
    if (!learned.size || event.pointerType==='touch' || !document.documentElement.hasAttribute('data-tk-keyboard')) return;
    const element = event.target.closest?.('.tk-key-owner,[data-tk-help]');
    if (!element || element===owner || (event.type==='focusin' && !element.matches(':focus-visible'))) return;
    hide();
    owner = element;
    timer = setTimeout(() => show(element), event.type==='focusin' ? 0 : 420);
  }
  for (const name of ['pointerover','focusin']) document.addEventListener(name,schedule,true);
  for (const name of ['pointerout','focusout']) document.addEventListener(name,event=>{
    if (owner && !owner.contains(event.relatedTarget)) hide();
  },true);
  for (const name of ['pointerdown','keydown','scroll','resize','blur']) window.addEventListener(name, hide, true);
}

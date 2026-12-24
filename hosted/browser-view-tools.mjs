import {addShortcut, learnShortcut, matchesPlainKey, setShortcutActive, shortcutKeys} from '../preview/keyboard-hints.mjs';

// Keep the original dock in the stage. Navigation replaces its children as the
// camera, measurement and fallback modes change, and owns all their actions.
export function prepareViewTools(host) {
  const dock = host.querySelector('.tk-review-tools');
  const controls = document.createElement('div');
  controls.className = 'view-controls';
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'view-toggle';
  toggle.setAttribute('aria-label', 'View controls');
  dock.id = 'view-tools';
  toggle.setAttribute('aria-controls', dock.id);
  toggle.innerHTML = '<svg aria-hidden="true" width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="M3 9V4h5m8 0h5v5m0 6v5h-5m-8 0H3v-5 M8 9h8v6H8z"/></svg>';
  addShortcut(toggle, 'menu.close');
  dock.before(controls);
  controls.append(toggle, dock);

  function expand(open) {
    toggle.setAttribute('aria-expanded', String(open));
    setShortcutActive(toggle, open);
    const active = dock.querySelector('.tk-key-owner');
    if (active) setShortcutActive(active, !open);
  }
  expand(false);
  const expanded = () => toggle.getAttribute('aria-expanded') === 'true';
  toggle.addEventListener('click', () => {
    expand(!expanded());
    toggle.focus({preventScroll:true});
  });
  dock.addEventListener('click', event => {
    const button = event.target.closest('button');
    // The fallback camera allows several rotations and zooms in succession.
    if (!button || (host.dataset.reviewView === 'still' && !button.hasAttribute('aria-pressed'))) return;
    expand(false);
    toggle.focus({preventScroll:true});
  });
  controls.addEventListener('keydown', event => {
    if (!expanded() || !matchesPlainKey(event, shortcutKeys('menu.close'))) return;
    event.preventDefault();
    learnShortcut('menu.close');
    expand(false);
    toggle.focus();
  });
  function closeOutside(event) {
    if (expanded() && !controls.contains(event.target)) expand(false);
  }
  document.addEventListener('pointerdown', closeOutside);
  document.addEventListener('focusin', closeOutside);
}

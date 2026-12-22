import { createShowHintsButton, keyHint, learnShortcut, matchesPlainKey, shortcutHelp, shortcutKeys } from './keyboard-hints.mjs';

// Keep the model fields visible on large screens and in a disclosure on smaller ones.
const compact = matchMedia('(max-width: 820px)');
const modelSettings = document.querySelector('#model-settings');
const display = document.querySelector('#display');
const menus = [modelSettings, display, document.querySelector('#collaboration')];
const closeKey = shortcutKeys('menu.close');
const showHints = createShowHintsButton();
display.querySelector('.display-fields').append(showHints);
showHints.addEventListener('click', () => display.querySelector('summary').focus());
for (const menu of menus) {
  menu.querySelector('div').append(keyHint('menu.close'));
  shortcutHelp(menu.querySelector('summary'), ['menu.close']);
}

function adaptModelMenu() {
  modelSettings.open = !compact.matches;
}
compact.addEventListener('change', adaptModelMenu);
adaptModelMenu();

function dismissible(menu) {
  return menu.open && (menu !== modelSettings || compact.matches);
}
document.addEventListener('pointerdown', event => {
  for (const menu of menus) if (dismissible(menu) && !menu.contains(event.target)) menu.open = false;
});
document.addEventListener('keydown', event => {
  if (!matchesPlainKey(event, closeKey) || event.target.closest?.('dialog[open]')) return;
  const open = menus.filter(dismissible);
  const menu = open.find(item => item.contains(event.target)) ?? open.at(-1);
  if (!menu) return;
  event.preventDefault();
  if (menu.contains(document.activeElement)) menu.querySelector('summary').focus();
  learnShortcut('menu.close');
  menu.open = false;
});

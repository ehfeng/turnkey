import {accountIconArt} from './account-icon-art.mjs';

export const accountIcons = Object.freeze({
  cat:'Cat', dog:'Dog', fox:'Fox', rabbit:'Rabbit',
  bear:'Bear', owl:'Owl', frog:'Frog', panda:'Panda',
  tiger:'Tiger', elephant:'Elephant', pig:'Pig', penguin:'Penguin',
});

export function isAccountIcon(value) {
  return typeof value === 'string' && Object.hasOwn(accountIcons, value);
}

// Only built-in artwork reaches markup. Remote peers supply an ID.
export function accountIconSvg(icon, size = 26) {
  if (!isAccountIcon(icon)) return '';
  return `<svg data-account-icon="${icon}" width="${size}" height="${size}" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${accountIconArt[icon]}</svg>`;
}

// Shared by the hosted viewer and its account pages. The Vite HTML entries
// inline these same icons so archived projects don't depend on /app/ routes.
export function browserIcons(image = name => '/app/brand/'+name) {
  return `<link rel="icon" href="${image('favicon.ico')}" sizes="16x16 32x32" media="not (prefers-color-scheme: dark)">
<link rel="icon" type="image/svg+xml" sizes="any" href="${image('icon-light.svg')}" media="(prefers-color-scheme: light)">
<link rel="icon" type="image/svg+xml" sizes="any" href="${image('icon-dark.svg')}" media="(prefers-color-scheme: dark)">
<link rel="apple-touch-icon" sizes="180x180" href="${image('apple-touch-icon.png')}">`;
}

export const browserBrand = `${browserIcons()}
<link rel="stylesheet" href="/app/brand.css">`;

const lockup = '<img src="/app/brand/lockup.svg" alt="turnkey.place">';
export const homeBrand = `<a class="home-brand" href="/">${lockup}</a>`;
export const projectBrand = `<a class="home-brand" href="/">
<picture><source media="(max-width: 72rem)" srcset="/app/brand/icon-light.svg">${lockup}</picture></a>`;
export const accountBrand = `<header class="house-header"><span class="home-brand">${lockup}</span></header>`;

// Retained viewers may be served under any prefix with only their HTML, JS
// and CSS. Keep the tab icons in the document for those builds.
import {readFileSync} from 'node:fs';
import {browserIcons} from '../shared/browser-brand.mjs';

function image(name) {
  const mime = {svg:'image/svg+xml',png:'image/png',ico:'image/x-icon'}[name.split('.').at(-1)];
  const data = readFileSync(new URL('../preview/brand/'+name, import.meta.url));
  return 'data:'+mime+';base64,'+data.toString('base64');
}

export const inlineIcons = browserIcons(image);

export const viewerBrand = {
  name: 'turnkey-viewer-brand',
  transformIndexHtml(html) {
    return html.replace('<!-- turnkey:icons -->', inlineIcons);
  },
};

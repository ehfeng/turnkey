import {accountBrand} from '../shared/browser-brand.mjs';

// An independently deployed account service can still serve the old policies
// and headers on its HTML pages that link /app/house.css.
const loginPolicies = [
  "default-src 'none'; style-src 'self'; frame-ancestors 'none'",
  "default-src 'none'; style-src 'self'; img-src 'self'; frame-ancestors 'none'",
];
const consentPolicies = loginPolicies.map(policy => policy + "; base-uri 'none'");
const fontPolicy = "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; frame-ancestors 'none'";

function accountHeader(html, consent) {
  // Match only the original, logo-only masthead. Never replace text in a
  // consent prompt, form field, return URL, project title or custom header.
  const start = '<header class="house-header"><span class="home-brand">';
  const end = '</span></header>';
  const at = html.indexOf(start);
  const after = html.indexOf(end, at);
  if (at < 0 || after < 0) return html;
  const logo = html.slice(at + start.length, after);
  if (logo === '<img src="/app/brand/lockup.svg" alt="turnkey.place">')
    return html.replace(start + logo + end, consent ? '' : accountBrand);
  if (!logo.startsWith('<svg role="img" aria-label="turnkey.place" ') ||
      !logo.endsWith('>turnkey.place</text></svg>') || logo.includes('</svg><')) return html;
  // The inline version has no img-src permission. Keep the original door.
  const short = logo.replaceAll('turnkey.place','turnkey')
    .replace('viewBox="0 0 202 32" width="202"', 'viewBox="0 0 132 32" width="132"')
    .replace('textLength="160"', 'textLength="90"');
  return html.replace(start + logo + end, consent ? '' : start + short + end);
}

export async function fetchAccountPage(directory, request, pathname) {
  const response = await directory.fetch(request);
  if (request.method !== 'GET' || response.headers.get('Content-Type') !== 'text/html; charset=utf-8')
    return response;
  const policy = response.headers.get('Content-Security-Policy');
  const login = pathname === '/auth/google/callback' && [400, 403, 502].includes(response.status);
  const consent = /^\/oauth\/(?:account|projects\/[\w-]+)\/authorize$/.test(pathname) && response.status === 200;
  if (!login && !consent) return response;
  const needsFonts = (login ? loginPolicies : consentPolicies).includes(policy);
  if (!needsFonts && policy !== (login ? fontPolicy : fontPolicy + "; base-uri 'none'")) return response;
  const original = await response.text();
  const html = accountHeader(original, consent);
  const result = new Response(html, response);
  if (html !== original) {
    for (const key of ['Content-Length','ETag','Last-Modified','Content-Encoding','Digest','Content-Digest'])
      result.headers.delete(key);
  }
  if (needsFonts) result.headers.set('Content-Security-Policy', policy + "; font-src 'self'");
  return result;
}

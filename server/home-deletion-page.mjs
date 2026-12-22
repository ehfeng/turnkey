import {browserBrand} from '../shared/browser-brand.mjs';
import {signInPath} from '../shared/project-links.mjs';
import {readOAuthBody} from './oauth-body.mjs';

const headers = {
  'Cache-Control':'no-store', 'Referrer-Policy':'strict-origin', 'X-Content-Type-Options':'nosniff',
  'Content-Type':'text/html; charset=utf-8',
  'Content-Security-Policy':"default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const escape = value => value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const single = (fields,key) => fields.getAll(key).length === 1 ? fields.get(key) : null;

function page(title, body, status = 200) {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · turnkey.place</title>${browserBrand}
<link rel="stylesheet" href="/app/house.css">
<body data-onboarding="consent"><main class="home-content">
<h1>${title}</h1>${body}</main></body></html>`, {headers,status});
}

export async function deletionPage(request, accounts, directory) {
  const url = new URL(request.url);
  const post = request.method === 'POST';
  if (!post && request.method !== 'GET') return new Response(null, {status:405,headers:{...headers,Allow:'GET, POST'}});
  const user = await accounts.account(request);
  if (!post && !user) return new Response(null,{status:303,headers:{...headers,Location:signInPath(url.pathname+url.search)}});
  if (!user || (post && request.headers.get('Origin') !== url.origin))
    return page('Sign in to Turnkey','<p>Open the approval link in your own account.</p>',403);
  const target = {projectId:single(url.searchParams,'projectId'),requestId:single(url.searchParams,'requestId')};
  let decision, text;
  if (post) {
    const body = await readOAuthBody(request);
    if (!body || request.headers.get('Content-Type')?.split(';')[0] !== 'application/x-www-form-urlencoded')
      return page('Invalid request','<p>Use the form on Turnkey.</p>',400);
    const fields = new URLSearchParams(await body.text());
    decision = single(fields,'decision');
    text = single(fields,'confirmationText');
  }
  try {
    const home = directory.reviewHomeDeletion(user.subject, target, decision, text);
    if (decision === 'cancel') return page('Deletion cancelled','<p>This request can no longer be used.</p>');
    const expiry = new Date(home.expiresAt).toUTCString();
    if (decision === 'approve') return page('Deletion approved',
      '<p>Return to your assistant to finish deleting this home before '+expiry+'.</p>');
    return page('Permanently delete this home?',`
<p>Deleting <strong><bdi>${escape(home.name)}</bdi></strong> will erase its design, revision history and files for everyone. This cannot be undone.</p>
<p>Your assistant can finish deletion after you approve. Approval expires at ${expiry}.</p>
<form method="post">
<p id="phrase">Type <strong>${escape(home.confirmationText)}</strong> to confirm.</p>
<input name="confirmationText" aria-labelledby="phrase" autocomplete="off" autocapitalize="off" spellcheck="false" required>
<button class="home-primary" name="decision" value="approve">Approve permanent deletion</button>
<button class="home-secondary" name="decision" value="cancel" formnovalidate>Cancel</button></form>`);
  } catch (error) {
    if (error.status === 400) return page('Check your confirmation','<p>Go back and enter the exact text shown on the form.</p>',400);
    if (error.status === 404 || error.status === 403)
      return page('Request unavailable','<p>Check your account or ask your assistant for a new link.</p>',404);
    throw error;
  }
}

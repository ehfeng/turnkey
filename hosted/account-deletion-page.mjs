import {accountSessionDigest} from '../server/account-google.mjs';
import {readOAuthBody} from '../server/oauth-body.mjs';
import {browserBrand} from '../shared/browser-brand.mjs';
import {signInPath} from '../shared/project-links.mjs';
import {escapeHtml as escape} from '../shared/html.mjs';

const headers = {
  'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'private, no-store',
  'X-Content-Type-Options':'nosniff', 'X-Robots-Tag':'noindex', 'Referrer-Policy':'strict-origin',
  'Content-Security-Policy':"default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const path = '/auth/delete-account';
const phrase = 'DELETE MY ACCOUNT';
const home = '<a class="home-primary" href="/">Return home</a>';
const retry = '<a class="home-primary" href="'+path+'">Review account deletion</a>';

function page(title, body, status = 200) {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · turnkey.place</title>${browserBrand}
<link rel="stylesheet" href="/app/house.css">
<body data-onboarding="consent" class="account-deletion"><main class="home-content">
<h1>${title}</h1>${body}</main></body></html>`, {status,headers});
}

function blocked({blockers,status}, contact) {
  const operator = contact ? '<a href="mailto:'+escape(contact)+'">'+escape(contact)+'</a>' : 'your Turnkey operator';
  const legacy = blockers.some(item => item.legacy);
  const owned = blockers.some(item => !item.legacy);
  const list = blockers.map(item =>
    `<li><bdi>${escape(item.name)}</bdi> (/${escape(item.slug)}, ${escape(item.status)}${item.legacy ? ', separate sign-in' : ''})</li>`).join('');
  return page('Review these homes first',`
${owned ? '<p>You can’t delete your account while you’re the only owner of a home, including an archived home.</p>' : ''}
${legacy ? '<p>A listed home uses a separate sign-in service. Ask the operator to revoke that access before deleting your account.</p>' : ''}
<ul class="account-blockers">${list}</ul>
${blockers.some(item => item.status === 'pending') ? '<p>For a pending home, <a href="/new">finish project setup</a>. For a Mallorn House copy, reopen Make a copy with the same layout.</p>' : ''}
<p>Contact ${operator} to transfer ownership or get help with a listed home.</p>
${owned ? '<p>For a Turnkey-managed home, you can also ask your assistant to start a separate deletion request. Approve it only if you want to delete that home for everyone.</p>' : ''}${home}`,status);
}

function confirmationPage({displayName,remainingSharedCount:count,confirmationToken,expiresAt}) {
  const name = displayName ? 'the profile for <strong><bdi>'+escape(displayName)+'</bdi></strong>' : 'your profile';
  const shared = count === 1 ? 'your shared home' : 'your '+count+' shared homes';
  const expiry = new Date(expiresAt).toISOString().slice(11,19);
  return page('Delete your Turnkey account?',`
<p>We’ll delete ${name}, sign you out and revoke assistant access for this account. You can’t undo this.</p>
${count ? '<p>You’ll lose access to '+shared+'. Other members keep the designs, files and shared history.</p>' : ''}
<p>Your Google account, chats and any separate legacy connections stay intact.</p>
<p>Confirm by ${expiry} UTC.</p>
<form method="post" action="${path}">
<input type="hidden" name="confirmationToken" value="${escape(confirmationToken)}">
<p id="phrase">Type <strong>${phrase}</strong> to confirm.</p>
<input name="confirmationText" aria-labelledby="phrase" autocomplete="off" autocapitalize="off" spellcheck="false" required pattern="${phrase}">
<!-- Enter in the text field must never activate the destructive action. -->
<button type="submit" hidden disabled></button>
<button class="home-primary" name="decision" value="delete">Permanently delete account</button>
<a class="home-secondary" href="/">Cancel</a></form>`);
}

async function readConfirmation(request) {
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/x-www-form-urlencoded') return null;
  const body = await readOAuthBody(request);
  if (!body) return null;
  const fields = new URLSearchParams(await body.text());
  const confirmationText = fields.get('confirmationText'), confirmationToken = fields.get('confirmationToken');
  if ([...fields].length !== 3 || fields.get('decision') !== 'delete' || !confirmationToken || confirmationText !== phrase) return null;
  return {confirmationToken,confirmationText};
}

export async function accountDeletionPage(request, directory, {contact,legacyProjectId}) {
  const url = new URL(request.url);
  const post = request.method === 'POST';
  if (!post && request.method !== 'GET') return new Response(null,{status:405,headers:{...headers,Allow:'GET, POST'}});
  if (url.search) return page('Invalid request','<p>Open account settings in Turnkey.</p>'+home,400);
  if (post && request.headers.get('Origin') !== url.origin)
    return page('Invalid request','<p>Use the form on Turnkey.</p>'+home,403);
  const confirmation = post ? await readConfirmation(request) : undefined;
  if (post && !confirmation) return page('Check your confirmation','<p>Type the exact phrase on the form.</p>'+retry,400);

  // Only a live account session in the directory can authorize this operation.
  // Never fall back to an editor session or take a subject from the client.
  const hash = await accountSessionDigest(request);
  const unavailable = () => page('Account deletion unavailable','<p>Try again later or contact your Turnkey operator.</p>'+home,503);
  let result;
  try {
    result = hash ? await directory.accountDeletion(hash,confirmation,legacyProjectId) : {status:401};
  } catch {
    return unavailable();
  }
  if (result?.status === 401) {
    if (!post) return new Response(null,{status:303,headers:{...headers,Location:signInPath(path)}});
    return page('Sign in again','<p>Your session has ended.</p>'+retry,403);
  }
  if (result?.status === 200 && post && result.deleted === true) {
    const response = page('Account deleted','<p>Your Turnkey account has been deleted. You’re signed out.</p><p>To remove any local drafts, clear Turnkey’s site data in your browser.</p>'+home);
    for (const name of ['__Host-turnkey-account','__Host-turnkey-editor'])
      response.headers.append('Set-Cookie',name+'=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0');
    response.headers.set('Clear-Site-Data','"cache"');
    return response;
  }
  if ([200,409].includes(result?.status) && result.blockers?.length) return blocked(result,contact);
  if (post && [400,403,409].includes(result?.status))
    return page('Review your account again','<p>This confirmation is no longer valid. Check your account and start again.</p>'+retry,result.status);
  if (!post && result?.status === 200 && Array.isArray(result.blockers) && result.confirmationToken &&
      Number.isFinite(Date.parse(result.expiresAt)) && Number.isSafeInteger(result.remainingSharedCount) && result.remainingSharedCount >= 0)
    return confirmationPage(result);
  return unavailable();
}

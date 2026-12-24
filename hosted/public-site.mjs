import {browserBrand, wordmark} from '../shared/browser-brand.mjs';
import {signInPath} from '../shared/project-links.mjs';
import {privateHeaders} from './worker-storage.mjs';
import {guideContent} from './public-guide.mjs';
import {policyContent} from './public-policies.mjs';
import {homeContent, mallornPath, projectContent} from './public-home.mjs';
import {canCopyMallorn} from './worker-mallorn.mjs';

// Keep all project selectors and unrecognized legacy queries on the viewer path.
export function isLandingVisit(params) {
  for (const key of params.keys()) {
    if (!/^(?:utm_[a-z_]+|gclid|fbclid|msclkid)$/i.test(key)) return false;
  }
  return true;
}

const guide = '/docs/mcp';
const apartment = '/demo/apartment';
const summary = 'Plan a home renovation in 3D. Compare floor plans, finishes and furniture layouts.';
const infoPaths = new Set([guide, guide+'/', apartment, apartment+'/', mallornPath, mallornPath+'/', '/robots.txt', '/sitemap.xml', '/llms.txt']);

function send(request, body, type, headers = {}) {
  return new Response(request.method === 'HEAD' ? null : body, {headers:{
    'Content-Type':type + '; charset=utf-8', 'X-Content-Type-Options':'nosniff',
    'Cache-Control':'public, max-age=300', ...headers,
  }});
}

// A verification file proves control of this origin. Never derive its contents from the request.
function verificationFile(pathname, {INDEXNOW_KEY:key, GOOGLE_VERIFICATION_FILE:file, OPENAI_APPS_CHALLENGE:challenge}) {
  if (pathname === '/.well-known/openai-apps-challenge' && typeof challenge === 'string' && /^[^\s\p{Cc}]+$/u.test(challenge))
    return {type:'text/plain', body:challenge};
  if (typeof key === 'string' && /^[0-9a-f]{32}$/.test(key) && pathname === '/'+key+'.txt')
    return {type:'text/plain', body:key};
  if (typeof file === 'string' && /^google[0-9a-f]{16}\.html$/.test(file) && pathname === '/'+file)
    return {type:'text/html', body:'google-site-verification: '+file};
}

// Only handle the directory's public pages. Root HTML still depends on the session.
export function publicResource(request, url, landing, env) {
  const {pathname, origin} = url;
  const proof = url.protocol === 'https:' && verificationFile(pathname, env);
  const policies = env.PUBLIC_POLICIES?.approved === true && env.PUBLIC_POLICIES;
  const policy = policies && /^\/docs\/(privacy|terms)\/?$/.exec(pathname)?.[1];
  if (!landing && !infoPaths.has(pathname) && !proof && !policy) return;
  if (!['GET','HEAD'].includes(request.method)) return new Response(null,{status:405,headers:{Allow:'GET, HEAD'}});
  if (proof) return send(request, proof.body, proof.type, {'Cache-Control':'public, max-age=0, no-transform'});
  const trailingSlash = pathname.endsWith('/') && (policy || infoPaths.has(pathname));
  if (url.protocol === 'http:' || trailingSlash) {
    const target = new URL(url);
    target.protocol = 'https:';
    if (trailingSlash) target.pathname = pathname.slice(0, -1);
    return Response.redirect(target, 308);
  }
  if (landing) return;
  if (policy) return page(request, origin, {docs:true, policies, policy});
  if (pathname === guide) return page(request, origin, {docs:true, policies});
  if (pathname === apartment) return page(request, origin, {policies});
  if (pathname === mallornPath) {
    // The native link is usable before the viewer and its layout controls load.
    const layout = url.searchParams.get('layout') === 'table-for-eight' ? 'table-for-eight' : 'fireside';
    return page(request, origin, {project:true, copyLayout:canCopyMallorn(env) && layout});
  }
  if (pathname === '/robots.txt') return send(request,
    `User-agent: *
Disallow: /auth/
Disallow: /oauth/

Sitemap: ${origin}/sitemap.xml
`, 'text/plain');
  if (pathname === '/sitemap.xml') return send(request,
    `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${origin}/</loc></url>
  <url><loc>${origin}${mallornPath}</loc></url>
  <url><loc>${origin}${guide}</loc></url>
</urlset>
`, 'application/xml');
  return send(request, `# turnkey.place

> ${summary}

## Getting started

- [3D renovation planner](${origin}/)
- [Interactive Mallorn House demo](${origin}${apartment})
- [Open the public Mallorn House project](${origin}${mallornPath})
- [Connect ChatGPT or Claude to Turnkey](${origin}${guide})

## Model Context Protocol

- [Account MCP server](${origin}/mcp) — Streamable HTTP with OAuth.
- [Protected resource metadata](${origin}/.well-known/oauth-protected-resource/mcp)

With the user's authorization, call \`list_homes\` to find accessible homes. Confirm the intended home before editing. The Mallorn House demo and its read-only project run locally in the viewer and have no account project ID.${canCopyMallorn(env) ? ' To make a requested private copy, use `create_home` with `template` set to `mallorn-house` when available. Edit only the returned project ID.' : ''}
`, 'text/plain');
}

export function landingPage(request, policies) {
  return page(request, new URL(request.url).origin, {landing:true, policies});
}

function page(request, origin, {docs = false, landing = false, project = false, copyLayout, policies, policy} = {}) {
  const article = policy && policyContent(policy, policies);
  const links = policies?.approved === true ? '<a href="/docs/privacy">Privacy</a><a href="/docs/terms">Terms</a>' : '';
  const canonical = origin + (project ? mallornPath : policy ? '/docs/'+policy : docs ? guide : '/');
  const image = origin + '/app/living-room.jpg';
  const title = (project ? 'Mallorn House' : article ? article.title : docs ? 'MCP setup guide for ChatGPT and Claude' : '3D Renovation Planner')+' · turnkey.place';
  const description = project ? 'Explore three levels of Mallorn House in 3D, measure the floor plans and compare two furniture layouts.'
    : article ? article.title+' for Turnkey and connected assistants.' : docs ? 'Connect ChatGPT or Claude to the Turnkey MCP server. Check access to your homes, review measurements and try a new furniture layout.' : summary;
  const data = docs
    ? {'@type':'TechArticle', headline:title, url:canonical, description}
    : {'@type':'WebApplication', name:'turnkey.place', alternateName:'Turnkey', url:canonical, description, applicationCategory:'DesignApplication',
       operatingSystem:'Web', screenshot:image, featureList:['3D home modeling','Furniture placement','Renovation design comparison']};
  const structured = JSON.stringify({'@context':'https://schema.org', ...data}).replaceAll('<','\\u003c');
  const brand = `<a class="wordmark" href="/">${wordmark}</a>`;
  const guideLink = '<a href="/docs/mcp">MCP guide</a>';
  const login = signInPath('/');
  const response = send(request, `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<meta name="description" content="${description}">
<link rel="canonical" href="${canonical}">
${browserBrand}
<meta property="og:site_name" content="turnkey.place">
<meta property="og:type" content="${docs ? 'article' : 'website'}">
<meta property="og:url" content="${canonical}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:image" content="${image}">
<meta property="og:image:alt" content="Mallorn House wrapped around an ancient tree in Turnkey’s 3D viewer">
<meta name="twitter:card" content="summary_large_image">
<script type="application/ld+json">${structured}</script>
<link rel="stylesheet" href="/app/${project ? 'house' : 'public'}.css">
${docs ? '<link rel="stylesheet" href="/app/public-guide.css">' : '<link rel="stylesheet" id="tk-preview-styles" href="/app/review-navigation.css">'}
${article ? '' : '<script type="module" src="/app/public.js"></script>'}
</head><body${project ? ' data-public-project' : docs ? '' : ' data-onboarding="sign-in"'}>
${project ? projectContent(copyLayout) : `<header class="mast wrap">${brand}
<nav aria-label="Main">
${docs ? '<a class="sign-in" href="/">Open Turnkey <span aria-hidden="true">↗</span></a>' :
  `${guideLink}
<a class="sign-in" rel="nofollow" href="${login}">Sign in <span aria-hidden="true">↗</span></a>`}
</nav></header>
<main>${article ? article.html : docs ? guideContent(origin, policies) : homeContent(login)}</main>
<footer class="foot wrap">${brand}${links}${docs ? guideLink : ''}<a href="https://github.com/ehfeng/turnkey">GitHub <span aria-hidden="true">↗</span></a></footer>`}
</body></html>`, 'text/html', {
    'Referrer-Policy':'no-referrer',
    'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'self'",
    ...(landing ? {...privateHeaders, 'X-Turnkey-Model':'sign-in'} : {}),
  });
  // Keep Cloudflare's automatic analytics script out of our self-only script policy.
  // https://developers.cloudflare.com/web-analytics/get-started/
  response.headers.set('Cache-Control', response.headers.get('Cache-Control')+', no-transform');
  return response;
}

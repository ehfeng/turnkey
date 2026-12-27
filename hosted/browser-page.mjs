import {latestMainUrl, newDesignLabel, versionsUrl} from './browser-links.mjs';
import {browserBrand, homeBrand} from '../shared/browser-brand.mjs';
import {accountIcons, accountIconSvg, isAccountIcon} from '../shared/account-icons.mjs';
import {REVIEW_NAME_MAX_LENGTH} from '../shared/collaboration-protocol.mjs';
import {privateViewKey, RENDER_VERSION} from './browser-geometry.mjs';
import {escapeHtml as escape} from '../shared/html.mjs';
import {projectRegions} from '../shared/project-region.mjs';

// All browser assets and APIs are served through the selected project's host.
function localPath(value, base) {
  const url = new URL(value, base);
  if (url.origin !== base.origin || url.username || url.password || url.hash || url.pathname.startsWith('//'))
    throw Error('Expected a same-origin hosted project URL.');
  return url.pathname + url.search;
}

function page(request, {title, attrs, content, script, style = '/app/house.css', fetchPreloads = [], state, status = 200}) {
  const base = new URL(request.url);
  const preloads = fetchPreloads.map(path=>'<link rel="preload" as="fetch" href="'+escape(localPath(path,base))+'" crossorigin="anonymous">\n').join('');
  const bodyAttributes = Object.entries(attrs).map(([key,value]) => `data-${key}="${escape(value)}"`).join(' ');
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)} · turnkey.place</title>
${browserBrand}
<link rel="stylesheet" href="${escape(localPath(style, base))}">
${preloads}<script type="module" src="${escape(localPath(script, base))}"></script></head><body ${bodyAttributes}>
${content}</body></html>`;
  const socketOrigin = base.origin.replace(/^http/, 'ws');
  return new Response(request.method === 'HEAD' ? null : body, {status, headers: {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', Vary: 'Cookie',
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    ...(state ? {'X-Turnkey-Model':state} : {}),
    'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' blob: ${socketOrigin}; font-src 'self'; img-src 'self' data: blob:; frame-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'self'`,
  }});
}

function accountIconPicker(icon) {
  if (typeof icon !== 'string') return '';
  const selected = isAccountIcon(icon) ? icon : '';
  function choice(id, label, artwork) {
    return `<label class="account-icon-option" title="${label}">
<input type="radio" name="icon" value="${id}" aria-label="${label}"${id === selected ? ' checked' : ''}>
<span aria-hidden="true">${artwork}</span></label>`;
  }
  const animals = Object.entries(accountIcons).map(([id,label]) => choice(id,label,accountIconSvg(id,30))).join('');
  return `<fieldset class="account-icons"><legend>Collaborator icon</legend>
<div class="account-icon-options">${animals}${choice('','Initials','Initials')}</div>
<p role="status"></p><p class="home-error" role="alert"></p></fieldset>`;
}

function accountMenu(base, {signOutUrl, displayName, icon}) {
  if (!signOutUrl) return '';
  const profile = typeof displayName !== 'string' ? '' : `<form class="account-profile" method="post" action="/api/account/profile">
<label>Display name<input name="displayName" autocomplete="nickname" autocapitalize="words" maxlength="${REVIEW_NAME_MAX_LENGTH}" value="${escape(displayName)}" aria-describedby="account-name-help"></label>
<p id="account-name-help">Shown to other project members and in shared reviews.</p>
<button class="account-save" type="submit">Save name</button>
<p role="status"></p><p class="home-error" role="alert"></p></form>`;
  return `<details class="account-menu"><summary><span>Account</span></summary>
<div>${profile}${profile && accountIconPicker(icon)}<button type="button" data-sign-out="${escape(localPath(signOutUrl, base))}">Sign out</button>
<a href="/">Home</a>
${signOutUrl === '/auth/sign-out' ? '<a class="account-delete" href="/auth/delete-account">Delete account…</a>' : ''}
<p class="home-error" role="alert" data-sign-out-error></p></div></details>`;
}

function projectTitle({title, projectId, homes, canCreate, linkHome, switchOnly = false}) {
  if (!homes || (!homes.length && !canCreate)) {
    if (switchOnly) return linkHome ? '<a href="/">Home</a>' : '';
    return linkHome
      ? `<h1><a href="/" title="Return home">${escape(title)}</a></h1>`
      : `<h1>${escape(title)}</h1>`;
  }
  const choices = homes.map(home => `<button data-home="${escape(home.id)}"${home.id === projectId ? ' aria-current="page"' : ''}>${escape(home.name)}</button>`).join('');
  const trigger = `<button aria-expanded="false" aria-controls="home-list"><span>${switchOnly ? 'Switch project' : escape(title)}</span></button>`;
  return `<div class="home-switcher">
${switchOnly ? trigger : '<h1>'+trigger+'</h1>'}
<nav id="home-list" aria-label="Projects" hidden>${choices}
${canCreate ? '<a href="/new">Create project…</a>' : ''}
${linkHome ? '<a href="/">Home</a>' : ''}
<p class="home-error" role="alert"></p></nav></div>`;
}

export function designRequestsPage(request, {projectId,owner,signedIn,signInUrl,homeUrl}) {
  return page(request,{title:'Proposals',script:'/app/design-requests.js',style:'/app/design-requests.css',
    attrs:{'project-id':projectId,'signed-in':signedIn,owner,'sign-in':signInUrl},
    content:`<main id="design-requests"${signedIn ? '' : ' data-brand-logo="/app/brand/lockup.svg"'}${homeUrl ? ' data-home-url="'+escape(homeUrl)+'"' : ''}></main>`});
}

export function reviewPage(request, {
  projectId, title = projectId, revisionId, branch = 'main', output, reviewDataUrl, renderUrl,
  member = false, editorKey = '', workspaceUrl, mainRevisionId, signInUrl = '/edit', layoutApi = '/api/review-layout/', nativeLayout,
  presenceApi, roomsApi = '/api/rooms', scriptUrl = '/app/house-review.js', styleUrl = '/app/house.css', homes, canCreate, designRequests, signOutUrl,
  displayName, icon, membersUrl, performanceVersion, sharing,
}) {
  if (!projectId || !revisionId || !output) throw Error('A project, selected revision, and model output are required.');
  const base = new URL(request.url);
  const directory = localPath(output, base);
  if (!directory.endsWith('/') || directory.includes('?')) throw Error('Expected a model output directory.');
  const room = base.searchParams.get('room');
  const scope = base.searchParams.get('scope') || (room ? 'room/'+room : 'house');
  const versions = workspaceUrl ?? versionsUrl(base, {projectId, branch, revisionId}, scope);
  const attrs = {
    'project-id': projectId, 'project-revision': revisionId, branch, output: directory,
    ...(renderUrl ? {'render-url':localPath(renderUrl, base)} : {}),
    'review-data': reviewDataUrl ? localPath(reviewDataUrl, base) : '',
    member: member ? 'true' : 'false', 'editor-key': member ? editorKey : '',
    'layout-api': member && layoutApi ? localPath(layoutApi, base) : '',
    ...(member && nativeLayout ? {'native-layout':'true'} : {}),
    'sign-in': signInUrl ? localPath(signInUrl, base) : '',
    ...(member && performanceVersion ? {'performance-version':performanceVersion} : {}),
    ...(member && presenceApi ? {'presence-api':localPath(presenceApi, base)} : {}),
    'rooms-api': roomsApi ? localPath(roomsApi, base) : '',
    ...(homes !== undefined ? {directory:homes ? 'signed-in' : 'signed-out'} : {}),
  };
  const versionsLink = member || homes === undefined
    ? `<a id="project-versions"${workspaceUrl == null ? ' data-sync-room' : ''} href="${escape(localPath(versions, base))}">Project versions</a>` : '';
  const currentMain = branch === 'main' && revisionId === mainRevisionId;
  const mainStatus = currentMain ? '<span id="current-main" role="status">✓ Latest main</span>' : '';
  let mainPrompt = '';
  if (mainRevisionId && !currentMain) {
    const href = escape(localPath(latestMainUrl(base, scope), base));
    mainPrompt = branch === 'main'
      ? `<a id="latest-main" href="${href}" aria-labelledby="view-latest" aria-describedby="design-update">${newDesignLabel}</a>`
      : `<a id="latest-main" href="${href}">Latest main</a>`;
  }
  // A signed-in visitor can view a public project without being a member.
  const signedIn = Boolean(member || homes || signOutUrl);
  const switcher = projectTitle({title,projectId,homes,canCreate,linkHome:signedIn && !signOutUrl,switchOnly:true});
  const brand = signedIn ? '' : '<a class="home-brand" href="/"><img src="/app/brand/mark.svg" width="32" height="32" alt="turnkey"></a>';
  const requestsLink = designRequests ? `<a href="/design-requests?projectId=${encodeURIComponent(projectId)}">${member?'Proposals':'Fork design'}</a>` : '';
  const membersLink = membersUrl ? `<a href="${escape(localPath(membersUrl, base))}">Project members</a>` : '';
  // Abbreviate UUIDs and digests for display only. Keep readable project IDs intact.
  const revision = String(revisionId).replace(/^(?:sha256:)?([a-f0-9]{8})[a-f0-9-]{24,}$/i, '$1');
  const record = `<div class="house-record" title="${escape(branch)} · ${escape(revisionId)}"><span id="house-counts"></span> Rev ${escape(revision)}${branch === 'main' ? '' : ' / '+escape(branch)}</div>`;
  const content = `<header class="house-header review-header">
<div class="house-project">
  ${brand}<h1><button type="button" id="project-menu-toggle" aria-controls="project-panel" aria-expanded="false">
    <span class="project-name">${escape(title)}</span><span id="review-location">Whole house</span>
  </button></h1>
  <div class="project-panel" id="project-panel" hidden>
    <div id="review-navigation"></div>
    <div id="review-tools" role="group" aria-label="House review controls"></div>
    <nav class="review-versions" aria-label="Project navigation">${member ? '<button id="open-renovation" type="button">Renovation plan</button>' : ''}${versionsLink}${mainStatus}${requestsLink}${membersLink}</nav>
    ${switcher}${accountMenu(base, {signOutUrl, displayName, icon})}${record}
  </div>
</div>
<div id="main-update" aria-live="polite" aria-atomic="true">${mainPrompt}</div>
<div id="review-people"></div>
${member && sharing && homes && signOutUrl==='/auth/sign-out' ? '<button id="share-view" type="button" aria-haspopup="dialog" hidden>Share</button>' : ''}</header>
<main id="review-stage" data-drawing-board aria-label="House design"></main>
<div id="review-warnings"></div><p id="review-status" role="status">Opening design…</p>`;
  // A link preload cannot send the private viewer's cache partition header.
  const fetchPreloads = [!privateViewKey(directory) && directory+'scene.json?render='+RENDER_VERSION, attrs['review-data']].filter(Boolean);
  return page(request, {title, attrs:{...attrs,overview:''}, content, script:scriptUrl, style:styleUrl, fetchPreloads, state:homes ? 'ready' : undefined});
}

function unfinishedHomes({pendingHomes, morePending}) {
  if (!pendingHomes?.length) return '';
  const choices = pendingHomes.map(({name, slug, requestId, region}) =>
    `<button type="button" data-resume-home="${escape(JSON.stringify({name, slug, requestId, region}))}">
Finish creating <bdi>${escape(name)}</bdi><small>/${escape(slug)} · ${escape(projectRegions[region] ?? 'Automatic')}</small></button>`).join('');
  return `<section class="unfinished-homes" aria-label="Unfinished projects">${choices}
${morePending ? '<p>More unfinished projects will appear here as you finish these.</p>' : ''}
<div class="home-error" role="alert"></div></section>`;
}

function creationForm(host, {copyLayout, pending, pendingHomes, supportsHomeRegion = true}) {
  const layout = copyLayout === 'table-for-eight' ? 'Table for eight' : 'Fireside';
  const description = pending ? `Finish saving your private copy of <strong>${layout}</strong>.` : copyLayout
    ? `Your copy starts with <strong>${layout}</strong>. Choose <strong>Furniture</strong> from the project menu to try new arrangements without changing the public project.`
    : pendingHomes?.length ? 'Or start a new private project below. You can add floor plans later.'
    : 'Choose a name and a web address for your private project. You can add floor plans later.';
  const name = pending?.name ?? 'Mallorn House';
  const slug = copyLayout && (pending?.slug ?? 'mallorn-house-' + crypto.randomUUID().slice(0,8));
  const value = text => copyLayout ? ` value="${escape(text)}"${pending ? ' readonly' : ''}` : '';
  const copy = copyLayout ? ` data-copy-layout="${escape(copyLayout)}"` : '';
  const resume = pending ? ` data-copy-request="${escape(pending.requestId)}"` : '';
  const regions = Object.entries(projectRegions).map(([code,label]) =>
    `<option value="${escape(code)}"${pending?.region === code ? ' selected' : ''}>${escape(label)}</option>`).join('');
  return `<p>${description}</p>
<form id="create-home" method="post" action="${supportsHomeRegion ? '/api/homes/regional' : '/api/homes'}"${copy}${resume}>
<label>Home name<input name="name" maxlength="128" required autocomplete="off"${value(name)}></label>
<label>Project URL<span class="home-url"><span aria-hidden="true">${escape(host)}/</span><input name="slug" required
  autocapitalize="none" autocomplete="off" spellcheck="false" aria-describedby="url-error"${value(slug)}></span></label>
<div id="url-error" class="home-error" role="alert"></div>
${supportsHomeRegion ? `<div><label>Home region<select name="region" aria-describedby="region-help"${pending ? ' disabled' : ''}>
<option value="">Automatic</option>${regions}</select></label>
<p id="region-help">${pending ? 'This copy keeps the original region choice.' : 'Automatic uses your current region, then your saved sign-in region, then Western North America. If you’re away, choose the region closest to the home.'}</p></div>` : ''}
<button class="home-primary" type="submit">${pending ? 'Finish private copy' : copyLayout ? 'Create private copy' : 'Create project'}</button></form>`;
}

function setup({title, projectId, projectUrl, mcpUrl}, base) {
  const url = base.origin + localPath(projectUrl, base);
  const connector = base.origin + localPath(mcpUrl, base);
  const prompt = `Help me set up ${title} in Turnkey at ${url} (project ID: ${projectId}). Connect to Turnkey and confirm you can edit this project. Ask what floor plans, sketches, or measurements I have. Help me build the first model and tell me which dimensions still need checking.`;
  return `<p>Paste this prompt into your agent. Have a floor plan, a sketch or your first room’s measurements handy.</p>
<p id="setup-prompt" tabindex="0">${escape(prompt)}</p>
<button class="home-primary" id="copy-setup">Copy setup prompt</button>
<p id="copy-status" role="status"></p>
<details class="connection-help"><summary>How to connect your agent</summary>
<p>Add a custom MCP connector in your agent’s settings using this URL.</p>
<code>${escape(connector)}</code>
<p>Sign in with the same Google account. Grant write access to let the agent edit homes you can access. The setup prompt tells it which home to use.</p></details>`;
}

export function onboardingPage(request, options) {
  const {state, title, projectId, homes, canCreate, signInUrl, signOutUrl, displayName, icon, revisionId, copyLayout,
    canEdit = true, membersUrl} = options;
  const base = new URL(request.url);
  const signIn = signInUrl ? `<a class="home-primary" id="google-login" href="${escape(localPath(signInUrl, base))}">Continue with Google</a>` : '';
  let heading, controls;
  switch (state) {
    case 'sign-in':
      heading = copyLayout ? 'Copy Mallorn House' : 'Open your home';
      controls = (copyLayout ? '<p>Sign in to make a private copy you can edit and save.</p>'
        : '<p>Sign in to review your plans or start a new project.</p>') + signIn;
      break;
    case 'no-homes':
      heading = 'No homes on this account';
      controls = '<p>Choose a Google account that has access to your home.</p>' + signIn;
      break;
    case 'create':
      heading = copyLayout ? 'Copy Mallorn House' : 'Create your home';
      controls = (copyLayout ? '' : unfinishedHomes(options)) + creationForm(base.host, options);
      break;
    case 'copy-unavailable':
      heading = 'Copy unavailable';
      controls = '<p>Couldn’t check for a previous copy. Please try again.</p><button class="home-primary" id="check-status">Try again</button>';
      break;
    case 'empty':
      heading = canEdit ? 'Start your first model' : 'No model yet';
      controls = canEdit ? setup(options, base) : '<p>A project owner, admin or contributor can set up the first model.</p>';
      break;
    case 'building':
      heading = 'Building your first preview…';
      controls = '<p>Your model will open here when it’s ready.</p>';
      break;
    case 'failed':
      heading = 'The preview failed to build';
      controls = canEdit ? '<p>Your model is saved. Try building this revision again.</p><button class="home-primary" id="retry-preview">Retry preview</button>'
        : '<p>A project owner, admin or contributor can retry the preview.</p>';
      break;
    case 'unavailable':
      heading = 'Preview status unavailable';
      controls = '<button class="home-primary" id="check-status">Check status</button>';
      break;
    case 'missing':
      heading = 'Project unavailable';
      controls = signIn + `<a class="${signIn ? 'home-secondary' : 'home-primary'}" href="/">Return home</a>`;
      break;
    default: throw Error('Unknown onboarding state.');
  }
  const signedOut = state === 'sign-in' || (state === 'missing' && signInUrl && !signOutUrl);
  const header = signedOut ? homeBrand : projectId && title
    ? `<div class="house-project">${projectTitle({title,projectId,homes,canCreate,linkHome:!signOutUrl})}</div>`
    : '';
  const section = ['create','empty'].includes(state) ? 'Project setup' :
    ['building','failed','unavailable'].includes(state) ? 'Model preview' : 'Account access';
  const account = accountMenu(base, {signOutUrl, displayName, icon}) || (!header && state !== 'missing' ? '<a href="/">Home</a>' : '');
  const membersLink = membersUrl ? `<a class="home-secondary" href="${escape(localPath(membersUrl, base))}">Project members</a>` : '';
  const planner = projectId && ['empty','building','failed','unavailable'].includes(state)
    ? '<button type="button" class="home-secondary" id="open-renovation">Renovation plan</button>' : '';
  const content = `<header class="house-header">${header}<span class="house-section">${section}</span>${account}</header>
<main class="home-content"><h1>${heading}</h1>${controls}${planner}${membersLink}<div class="home-error" id="home-error" role="alert"></div></main>`;
  // Older onboarding scripts always post to /api/homes and omit the choice.
  // They must leave the regional form alone during a rolling deployment.
  const onboarding = state === 'create' && options.supportsHomeRegion !== false ? 'create-regional' : state;
  const attrs = {onboarding, 'project-id':projectId ?? '', 'project-revision':revisionId ?? ''};
  const status = state === 'missing' ? 404 : ['unavailable','copy-unavailable'].includes(state) ? 503 : 200;
  const response = page(request,{title:title || heading, content, attrs, script:'/app/onboarding.js', state, status});
  response.headers.set('X-Robots-Tag', 'noindex');
  return response;
}

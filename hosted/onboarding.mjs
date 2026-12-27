import {suggestSlug} from '../shared/project-slug.mjs';
import {prepareAccountMenu, prepareSwitcher, rememberInvitation, submitHomeAction} from './browser-homes.mjs';

function prepareCreation(form) {
  for (const button of document.querySelectorAll('[data-resume-home]')) {
    button.addEventListener('click', () => {
      const claim = JSON.parse(button.dataset.resumeHome);
      submitHomeAction('/regional', claim, button, document.querySelector('.unfinished-homes [role=alert]'));
    });
  }
  const {copyLayout:layout, copyRequest} = form.dataset;
  const name = form.elements.namedItem('name'), slug = form.elements.namedItem('slug');
  const region = form.elements.namedItem('region');
  const submit = form.querySelector('button[type=submit]'), error = form.querySelector('[role=alert]');
  let edited = false, attempt;
  name.addEventListener('input', () => {
    if (!edited) slug.value = suggestSlug(name.value);
  });
  slug.addEventListener('input', () => { edited = true; });
  form.addEventListener('input', () => {
    error.replaceChildren();
    slug.removeAttribute('aria-invalid');
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    // Resubmission after a dropped response must replay the same claim.
    const choice = region?.value || undefined;
    if (attempt?.name !== name.value || attempt.slug !== slug.value || attempt.region !== choice)
      attempt = {name:name.value, slug:slug.value, requestId:copyRequest ?? crypto.randomUUID(),
        ...(choice ? {region:choice} : {}),
        ...(layout ? {template:'mallorn-house', layout} : {})};
    name.readOnly = slug.readOnly = true;
    if (region) region.disabled = true;
    const label = submit.textContent;
    if (layout) submit.textContent = 'Copying…';
    const suggestion = await submitHomeAction(region ? '/regional' : '', attempt, submit, error);
    submit.textContent = label;
    name.readOnly = slug.readOnly = !!copyRequest;
    if (region) region.disabled = !!copyRequest;
    if (!suggestion) return;
    const use = document.createElement('button');
    use.type = 'button';
    use.textContent = 'Use ' + suggestion;
    use.addEventListener('click', () => {
      slug.value = suggestion;
      slug.dispatchEvent(new Event('input', {bubbles:true}));
      slug.focus();
    });
    slug.setAttribute('aria-invalid','true');
    error.append(' ', use);
  });
}

function prepareCopy(button) {
  const prompt = document.querySelector('#setup-prompt'), status = document.querySelector('#copy-status');
  let reset;
  button.addEventListener('click', async () => {
    clearTimeout(reset);
    try {
      await navigator.clipboard.writeText(prompt.textContent);
      status.textContent = 'Copied';
      reset = setTimeout(() => { status.textContent = ''; }, 2000);
    } catch {
      prompt.focus();
      getSelection()?.selectAllChildren(prompt);
      status.textContent = 'Copy the selected prompt manually.';
    }
  });
}

function watchModel(state, error) {
  const interval = state === 'building' ? 3000 : 15000;
  async function check() {
    if (!document.hidden) {
      try {
        const response = await fetch(location.href, {method:'HEAD', cache:'no-store'});
        const next = response.headers.get('X-Turnkey-Model');
        if (!next) throw Error('Missing preview status.');
        // Keep a schedule edit intact if the first model finishes in the background.
        if (next !== state && !document.querySelector('dialog.renovation[open]')) return location.reload();
        error.replaceChildren();
      } catch {
        const retry = document.createElement('button');
        retry.textContent = 'Check status';
        retry.onclick = () => location.reload();
        error.replaceChildren('Preview status unavailable. ', retry);
        return;
      }
    }
    setTimeout(check, interval);
  }
  setTimeout(check, interval);
}

prepareSwitcher();
prepareAccountMenu();
const data = document.body.dataset, error = document.querySelector('#home-error');
document.querySelector('#open-renovation')?.addEventListener('click',async()=>{
  try {
    const {openRenovation}=await import('../preview/renovation.mjs');
    openRenovation(data.projectId,{subscriptions:true});
  } catch { error.textContent='Renovation plan unavailable.'; }
});
const login = document.querySelector('#google-login');
if (login) rememberInvitation(login);
if (['create','create-regional'].includes(data.onboarding)) prepareCreation(document.querySelector('#create-home'));
const copySetup = document.querySelector('#copy-setup');
if (copySetup) prepareCopy(copySetup);
if (['building','empty'].includes(data.onboarding)) watchModel(data.onboarding, error);
document.querySelector('#check-status')?.addEventListener('click', () => location.reload());
document.querySelector('#retry-preview')?.addEventListener('click', event => {
  submitHomeAction('/retry', {id:data.projectId, revisionId:data.projectRevision}, event.currentTarget, error);
});

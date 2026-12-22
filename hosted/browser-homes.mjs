// A review invitation belongs in the URL fragment, never in the OAuth callback.
const invitationKey = path => 'turnkey:invite:' + path;

export function rememberInvitation(link) {
  link.addEventListener('click', () => {
    const invite = new URLSearchParams(location.hash.slice(1));
    if (!invite.has('room') || !invite.has('token')) return;
    const destination = new URL(link.href).searchParams.get('returnTo');
    if (!destination) return;
    try {
      sessionStorage.setItem(invitationKey(destination), location.hash);
    } catch { /* Storage may be disabled. Sign-in remains available. */ }
  });
}

export function restoreInvitation() {
  const key = invitationKey(location.pathname + location.search);
  try {
    const fragment = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    if (!location.hash && fragment?.startsWith('#')) history.replaceState(null, '', fragment);
  } catch { /* No stored invitation. */ }
}

export async function submitHomeAction(path, payload, button, error) {
  error.replaceChildren();
  button.disabled = true;
  try {
    const response = await fetch('/api/homes' + path, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload),
    });
    const result = await response.json();
    if (!response.ok) {
      error.textContent = result.error || 'Please try again.';
      return result.suggestion;
    }
    const url = new URL(result.url, location.origin);
    if (!result.url || url.origin !== location.origin) throw Error('Unexpected project URL.');
    location.assign(url);
  } catch {
    error.textContent = 'Couldn’t reach Turnkey. Check your connection and try again.';
  } finally {
    button.disabled = false;
  }
}

export function prepareSignOut() {
  const menu = document.querySelector('.account-menu');
  if (!menu) return;
  const summary = menu.querySelector('summary');
  const button = menu.querySelector('[data-sign-out]');
  const error = menu.querySelector('[role=alert]');
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && menu.open && menu.contains(event.target)) {
      menu.open = false;
      summary.focus();
      event.preventDefault();
    }
  }, true);
  function closeOutside(event) {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  }
  document.addEventListener('pointerdown', closeOutside);
  document.addEventListener('focusin', closeOutside);
  button.addEventListener('click', async () => {
    error.replaceChildren();
    button.disabled = true;
    try {
      // Unlike a form POST under no-referrer, fetch sends the same-origin Origin header.
      const response = await fetch(button.dataset.signOut, {method:'POST', redirect:'manual'});
      if (!response.ok && response.type !== 'opaqueredirect') throw Error('Sign-out failed.');
      location.replace('/');
    } catch {
      button.disabled = false;
      error.textContent = 'Couldn’t sign out. Try again.';
    }
  });
}

export function prepareSwitcher() {
  const menu = document.querySelector('.home-switcher');
  if (!menu) return;
  const trigger = menu.querySelector('[aria-controls]'), list = menu.querySelector('nav');
  function toggle(open) {
    list.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
  }
  trigger.addEventListener('click', () => toggle(list.hidden));
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !list.hidden) {
      toggle(false);
      trigger.focus();
      event.preventDefault();
    }
  });
  function closeOutside(event) {
    if (!list.hidden && !menu.contains(event.target)) toggle(false);
  }
  document.addEventListener('pointerdown', closeOutside);
  document.addEventListener('focusin', closeOutside);
  list.addEventListener('click', async event => {
    const button = event.target.closest('button[data-home]');
    if (!button || list.querySelector(':disabled')) return;
    await submitHomeAction('/select', {id:button.dataset.home}, button, list.querySelector('[role=alert]'));
  });
}

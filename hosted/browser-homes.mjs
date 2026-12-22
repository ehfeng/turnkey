import {keyHint, learnShortcut, matchesPlainKey, shortcutHelp, shortcutKeys} from '../preview/keyboard-hints.mjs';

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

export function prepareMenuShortcut(menu, contents) {
  const summary = menu.querySelector('summary');
  contents.append(keyHint('menu.close'));
  shortcutHelp(summary, ['menu.close']);
  menu.addEventListener('keydown', event => {
    if (!menu.open || !matchesPlainKey(event, shortcutKeys('menu.close'))) return;
    event.preventDefault();
    learnShortcut('menu.close');
    menu.open = false;
    summary.focus();
  });
}

function prepareAccountProfile(form) {
  const input = form.elements.namedItem('displayName');
  const save = form.querySelector('button[type=submit]');
  const status = form.querySelector('[role=status]');
  const error = form.querySelector('[role=alert]');
  const accountName = Object.assign(new EventTarget(), {value:input.defaultValue});
  function clearFeedback() {
    status.textContent = error.textContent = '';
  }
  form.addEventListener('input', clearFeedback);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (input.readOnly) return;
    clearFeedback();
    input.readOnly = true;
    save.setAttribute('aria-disabled', 'true');
    const failed = 'Couldn’t save your name. Try again.';
    try {
      const response = await fetch(form.action, {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({displayName:input.value})});
      const result = await response.json();
      if (!response.ok || typeof result?.displayName !== 'string') {
        error.textContent = typeof result?.error === 'string' ? result.error : failed;
        return;
      }
      input.value = accountName.value = result.displayName;
      accountName.dispatchEvent(new Event('change'));
      status.textContent = accountName.value ? 'Name saved.' : 'Name cleared.';
    } catch {
      error.textContent = failed;
    } finally {
      input.readOnly = false;
      save.removeAttribute('aria-disabled');
    }
  });
  return accountName;
}

export function prepareAccountMenu() {
  const menu = document.querySelector('.account-menu');
  if (!menu) return;
  prepareMenuShortcut(menu, menu.querySelector('div'));
  const button = menu.querySelector('[data-sign-out]');
  const error = menu.querySelector('[data-sign-out-error]');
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
  const profile = menu.querySelector('.account-profile');
  return profile ? prepareAccountProfile(profile) : undefined;
}

export function prepareSwitcher() {
  const menu = document.querySelector('.home-switcher');
  if (!menu) return;
  const trigger = menu.querySelector('[aria-controls]'), list = menu.querySelector('nav');
  list.append(keyHint('menu.close'));
  function toggle(open) {
    list.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
    shortcutHelp(trigger, open ? ['menu.close'] : []);
  }
  trigger.addEventListener('click', () => toggle(list.hidden));
  menu.addEventListener('keydown', event => {
    if (!list.hidden && matchesPlainKey(event, shortcutKeys('menu.close'))) {
      learnShortcut('menu.close');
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

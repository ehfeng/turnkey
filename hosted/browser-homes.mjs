import {keyHint, learnShortcut, matchesPlainKey, shortcutHelp, shortcutKeys} from '../preview/keyboard-hints.mjs';
import {readWalkthroughPose} from '../preview/walkthrough-link.mjs';

// Store review fragments locally over sign-in.
const invitationKey = path => 'turnkey:invite:' + path;

export function rememberInvitation(link) {
  link.addEventListener('click', () => {
    const invite = new URLSearchParams(location.hash.slice(1));
    if (!(invite.has('room') && invite.has('token')) && !readWalkthroughPose(location.hash)) return;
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
    if (path === '/regional' && response.status === 404) {
      error.textContent = 'Regional setup is temporarily unavailable. Keep this page open and try again later.';
      return;
    }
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

async function saveProfile(url, changes, accepted, fallback) {
  let response, result;
  try {
    response = await fetch(url, {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify(changes)});
    result = await response.json();
  } catch {
    throw Error(fallback);
  }
  if (!response.ok || !accepted(result)) {
    throw Error(typeof result?.error === 'string' ? result.error : fallback);
  }
  return result;
}

function prepareAccountIcons(picker, url, profile) {
  const radios = [...picker.querySelectorAll('input[type=radio]')];
  const status = picker.querySelector('[role=status]');
  const error = picker.querySelector('[role=alert]');
  let requested = profile.icon = radios.find(radio => radio.checked).value;
  let saving = false;
  picker.addEventListener('change', async event => {
    requested = event.target.value;
    status.textContent = error.textContent = '';
    if (saving) return;

    // Keyboard navigation can select several icons before a request finishes.
    // Send writes in order and keep only the newest pending selection.
    saving = true;
    while (requested !== profile.icon) {
      const icon = requested;
      try {
        await saveProfile(url, {icon}, result => result?.icon === icon, 'Couldn’t save your icon. Try again.');
        profile.icon = icon;
        profile.dispatchEvent(new Event('change'));
      } catch (failure) {
        if (icon !== requested) continue;
        requested = profile.icon;
        radios.find(radio => radio.value === requested).checked = true;
        error.textContent = failure.message;
      }
    }
    saving = false;
    if (!error.textContent) status.textContent = profile.icon ? 'Icon saved.' : 'Using initials.';
  });
}

function prepareAccountProfile(form, picker) {
  const input = form.elements.namedItem('displayName');
  const save = form.querySelector('button[type=submit]');
  const status = form.querySelector('[role=status]');
  const error = form.querySelector('[role=alert]');
  const profile = Object.assign(new EventTarget(), {value:input.defaultValue});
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
    try {
      const {displayName} = await saveProfile(form.action, {displayName:input.value},
        result => typeof result?.displayName === 'string', 'Couldn’t save your name. Try again.');
      input.value = profile.value = displayName;
      profile.dispatchEvent(new Event('change'));
      status.textContent = displayName ? 'Name saved.' : 'Name cleared.';
    } catch (failure) {
      error.textContent = failure.message;
    } finally {
      input.readOnly = false;
      save.removeAttribute('aria-disabled');
    }
  });
  if (picker) prepareAccountIcons(picker, form.action, profile);
  return profile;
}

function dismissOutside(menu, closeOutside) {
  if (menu.closest('.project-panel')) {
    // Inline sections must not move a pointer target between press and click.
    document.addEventListener('click', closeOutside);
  } else {
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('focusin', closeOutside);
  }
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
  dismissOutside(menu, closeOutside);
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
  return profile ? prepareAccountProfile(profile, menu.querySelector('.account-icons')) : undefined;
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
  dismissOutside(menu, closeOutside);
  list.addEventListener('click', async event => {
    const button = event.target.closest('button[data-home]');
    if (!button || list.querySelector(':disabled')) return;
    await submitHomeAction('/select', {id:button.dataset.home}, button, list.querySelector('[role=alert]'));
  });
}

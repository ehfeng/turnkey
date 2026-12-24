import {keyHint, learnShortcut, matchesPlainKey, shortcutHelp, shortcutKeys} from '../preview/keyboard-hints.mjs';

// Keep the project menu usable while geometry and optional tools are still loading.
export function prepareProjectMenu() {
  const trigger = document.querySelector('#project-menu-toggle');
  const panel = document.querySelector('#project-panel');
  const project = trigger.closest('.house-project');
  const controls = panel.querySelector('#review-navigation');
  panel.append(keyHint('menu.close'));
  const account = panel.querySelector('.account-menu');
  if (account) account.name = 'house-review-menu';
  panel.addEventListener('toggle', event => {
    const section = event.target;
    if (section.open && section.getBoundingClientRect().bottom > panel.getBoundingClientRect().bottom) {
      section.scrollIntoView({block:'nearest'});
    }
  }, true);

  function expand(open) {
    trigger.setAttribute('aria-expanded', String(open));
    shortcutHelp(trigger, open ? ['menu.close'] : []);
    panel.hidden = !open;
    if (open) panel.scrollTop = 0;
    else {
      for (const details of panel.querySelectorAll('details[open]')) details.open = false;
      panel.querySelector('.home-switcher [aria-expanded=true]')?.click();
    }
  }
  function dismiss() {
    expand(false);
    trigger.focus({preventScroll:true});
  }
  trigger.addEventListener('click', () => {
    expand(panel.hidden);
    trigger.focus({preventScroll:true});
  });
  project.addEventListener('keydown', event => {
    if (panel.hidden || !matchesPlainKey(event, shortcutKeys('menu.close'))) return;
    event.preventDefault();
    learnShortcut('menu.close');
    dismiss();
  });
  function outside(event) {
    if (!panel.hidden && !project.contains(event.target)) expand(false);
  }
  document.addEventListener('pointerdown', outside);
  document.addEventListener('focusin', outside);
  controls.addEventListener('change', dismiss);
  controls.addEventListener('click', event => {
    if (event.target.closest('button:not(.tk-show-hints)')) dismiss();
  });

  function connectTools(host) {
    const collaboration = panel.querySelector('.review-collaboration');
    if (collaboration?.open) {
      // Shared review invitations arrive with the join form already open.
      expand(true);
      const name = collaboration.querySelector('input');
      (name.value ? collaboration.querySelector('button') : name).focus();
      collaboration.addEventListener('turnkey:review-joined', () => {
        if (collaboration.contains(document.activeElement)) dismiss();
      }, {once:true});
    }
    const evidence = host.querySelector('.tk-review-evidence');
    if (evidence) {
      const review = document.createElement('button');
      review.type = 'button';
      review.textContent = 'Visual review';
      review.addEventListener('click', () => {
        dismiss();
        evidence.open = true;
        evidence.querySelector('summary').focus();
      });
      evidence.addEventListener('toggle', () => {
        if (!evidence.open && (evidence.contains(document.activeElement) || document.activeElement === document.body)) {
          trigger.focus({preventScroll:true});
        }
      });
      panel.querySelector('#review-tools').prepend(review);
    }
    // Wait for a successful load. On failure the error belongs in the open menu.
    const furniture = host.querySelector('.review-layout');
    if (furniture) {
      new MutationObserver(() => {
        if (!furniture.hidden && !panel.hidden) {
          expand(false);
          furniture.querySelector('.layout-close').focus({preventScroll:true});
        } else if (furniture.hidden && panel.hidden && document.activeElement === document.body) {
          trigger.focus({preventScroll:true});
        }
      }).observe(furniture, {attributeFilter:['hidden']});
    }
  }

  return {
    navigationMenu:{controls, label:document.querySelector('#review-location'), status:document.querySelector('#review-warnings')},
    connectTools,
  };
}

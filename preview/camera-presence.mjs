// Kept with the controls so hosts embedding a review get the same overlay.
const styles = `
.tk-presence {
  position: absolute; inset: 0; z-index: 8; pointer-events: none;
  font: 600 14px/1.25 var(--sans, system-ui, sans-serif);
}
.tk-presence[hidden], .tk-presence .tk-following[hidden] { display: none; }
.tk-presence[data-led] { box-shadow: inset 0 0 0 3px var(--leader); }
.tk-peer-stack {
  position: absolute; top: var(--peers-top, .8rem); right: var(--peers-right, 0);
  display: grid; grid-template-columns: minmax(0,1fr); justify-items: end; gap: .55rem; width: calc(42% + .9rem);
}
.tk-peers, .tk-peer-notice { margin-right: .9rem; max-width: calc(100% - .9rem); }
.tk-peers {
  display: flex; flex-wrap: wrap; justify-content: end; gap: 5px 0;
  padding: 3px 0; min-width: 0;
}
.tk-presence .tk-peer, .tk-presence .tk-following {
  appearance: none; position: relative; pointer-events: auto; margin: 0;
  box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center;
  font: inherit; color: white; background: var(--peer); border: 2px solid white;
  box-shadow: 0 1px 4px #231f1b30; cursor: pointer; text-transform: none;
}
.tk-presence .tk-peer {
  padding: 0; width: 36px; height: 36px; min-width: 0; min-height: 0;
  border-radius: 50%; font-size: 13px; letter-spacing: .02em;
}
.tk-presence .tk-peer + .tk-peer { margin-left: -3px; }
.tk-presence .tk-peer[data-self] { cursor: default; }
.tk-peer[data-self]::after {
  content: ""; position: absolute; right: -2px; bottom: -2px;
  width: 8px; height: 8px; background: #199665; border: 2px solid white; border-radius: 50%;
}
.tk-presence .tk-peer:disabled { cursor: default; opacity: .75; }
.tk-presence .tk-peer[data-leading] {
  z-index: 1; box-shadow: 0 0 0 2px var(--peer), 0 2px 6px #231f1b42;
}
.tk-presence .tk-peer:is(:hover,:focus-visible) { z-index: 2; }
.tk-presence button:focus-visible { outline: 2px solid var(--espresso, #231f1b); outline-offset: 3px; }
.tk-peer:is(:hover,:focus-visible)::before {
  content: attr(aria-label); position: absolute; right: -4px; top: calc(100% + 9px);
  width: max-content; max-width: min(38vw, 15rem); overflow-wrap: anywhere;
  padding: 6px 9px; border-radius: 6px; background: #231f1b; color: white;
  font: 500 13px/1.35 var(--sans, system-ui, sans-serif); letter-spacing: normal;
  box-shadow: 0 2px 6px #231f1b20; pointer-events: none;
}
.tk-peer[aria-pressed=true]::before { display: none; }
.tk-presence .tk-following {
  --peer: var(--leader); max-width: 100%; min-width: 0; gap: 7px; padding: 6px 13px 6px 10px;
  border: 0; border-radius: 9px 0 0 9px; min-height: 32px; box-shadow: none;
}
.tk-presence .tk-following:focus-visible {
  outline: 2px solid white; outline-offset: -4px;
}
.tk-presence .tk-following:disabled { opacity: 1; cursor: default; pointer-events: none; }
.tk-following span {
  overflow: hidden; overflow-wrap: anywhere; text-wrap: balance; text-align: center;
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
}
.tk-peer-notice:not(:empty) {
  background: #231f1b; color: white; padding: 7px 10px; border-radius: 6px; font-weight: 500;
}
.tk-following svg { flex: none; }
.tk-following:enabled::after { content: "×"; font: 18px/1 system-ui; }
.tk-presence button.tk-peer:enabled:hover { filter: brightness(1.1); }
.tk-following:enabled:hover::after { font-weight: 700; }
@media (pointer: coarse) {
  .tk-presence .tk-peer { width: 40px; height: 40px; }
  .tk-presence .tk-following { min-height: 40px; }
}
`;

const colors = ['#6750c2','#14736b','#b34420','#2861c6','#b53367','#4b7025',
  '#8c4bb3','#096d8f','#995608','#4356a1','#ac3441','#357653'];

function initials(name) {
  const words = name.trim().split(/\s+/u);
  const first = word => Array.from(word)[0] || '?';
  return (first(words[0]) + (words.length > 1 ? first(words.at(-1)) : '')).toUpperCase();
}

export function mountCameraPresence({viewport, container = viewport, onFollow}) {
  const doc = viewport.ownerDocument;
  const root = doc.createElement('div');
  root.className = 'tk-presence';
  root.hidden = true;
  root.innerHTML = `<style>${styles}</style><div class="tk-peer-stack">
    <div class="tk-peers" role="group" aria-label="Live participants"></div>
    <button type="button" class="tk-following" hidden>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M2 12Q12 -4 22 12Q12 28 2 12Z"/><circle cx="12" cy="12" r="3"/>
      </svg><span aria-live="polite"></span>
    </button><span class="tk-peer-notice" role="status"></span></div>`;
  container.append(root);
  const row = root.querySelector('.tk-peers');
  const badge = root.querySelector('.tk-following');
  const label = badge.querySelector('span');
  const notice = root.querySelector('.tk-peer-notice');
  let noticeTimer;
  function unavailable() {
    notice.textContent = 'Camera unavailable';
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice.textContent = ''; }, 3500);
  }
  const bubbles = new Map();
  const color = id => bubbles.get(id)?.style.getPropertyValue('--peer') || colors[0];
  let selected;
  badge.onclick = () => {
    bubbles.get(selected)?.focus({preventScroll:true});
    onFollow(null);
  };

  function update({peerId, name, peers, following, lease, hideLease}) {
    const members = peerId ? [...peers] : [];
    if (peerId && !members.some(p => p.id === peerId)) members.push({id:peerId, name});
    root.hidden = !members.length;
    if (following || root.hidden) notice.textContent = '';
    selected = following;
    const driver = following || (!hideLease && lease?.peerId);
    const leader = members.find(p => p.id === driver && driver !== peerId);
    // Reconcile by session ID so an incoming join or lease renewal preserves focus.
    for (const [id, bubble] of bubbles) {
      if (!members.some(p => p.id === id)) { bubble.remove(); bubbles.delete(id); }
    }
    for (const member of members) {
      const {id} = member;
      const self = id === peerId;
      const display = member.name?.trim() || 'Guest';
      let bubble = bubbles.get(id);
      if (!bubble) {
        bubble = doc.createElement(self ? 'span' : 'button');
        bubble.className = 'tk-peer';
        if (self) {
          bubble.dataset.self = '';
          bubble.setAttribute('role','img');
        } else {
          bubble.type = 'button';
          bubble.onclick = () => onFollow(selected === id ? null : id);
        }
        const used = new Set([...bubbles.keys()].map(color));
        bubble.style.setProperty('--peer', colors.find(c => !used.has(c)) || colors[0]);
        bubbles.set(id, bubble);
        row.insertBefore(bubble, self ? null : bubbles.get(peerId) ?? null);
      }
      bubble.textContent = initials(display);
      bubble.toggleAttribute('data-leading', leader?.id === id);
      bubble.setAttribute('aria-label', self ? display + ' (you)' : member.disabled ? display + ' · Camera unavailable' : 'Follow ' + display);
      if (!self) {
        bubble.disabled = Boolean(member.disabled);
        bubble.setAttribute('aria-pressed', String(id === following));
      }
    }
    root.toggleAttribute('data-led', Boolean(leader));
    badge.hidden = !leader;
    badge.disabled = !following;
    const message = !leader ? '' : following ? leader.name : leader.name + ' is steering';
    if (label.textContent !== message) label.textContent = message;
    badge.setAttribute('aria-label', following && leader ? 'Stop following ' + leader.name : message);
    badge.title = following && leader ? 'Stop following ' + leader.name : '';
    if (leader) root.style.setProperty('--leader', color(leader.id));
  }
  return {update, color, unavailable, dispose() { clearTimeout(noticeTimer); root.remove(); }};
}

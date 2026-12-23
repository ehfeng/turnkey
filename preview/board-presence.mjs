// Return the original image rectangle in viewport coordinates. Cropping for
// object-fit:cover happens *after* this mapping, on each browser independently.
export function imagePlacement(rect, naturalWidth, naturalHeight, fit, position = '50% 50%') {
  if (!naturalWidth || !naturalHeight || !rect.width || !rect.height) return null;
  let scale;
  if (fit === 'cover') scale = Math.max(rect.width / naturalWidth, rect.height / naturalHeight);
  else if (fit === 'contain') scale = Math.min(rect.width / naturalWidth, rect.height / naturalHeight);
  else if (fit === 'scale-down') scale = Math.min(1, rect.width / naturalWidth, rect.height / naturalHeight);
  else if (fit === 'none') scale = 1;
  const width = scale === undefined ? rect.width : naturalWidth * scale;
  const height = scale === undefined ? rect.height : naturalHeight * scale;
  const parts = position.split(/\s+/);
  const offset = (part, delta) => {
    if (part?.endsWith('px')) return parseFloat(part);
    if (part?.endsWith('%')) return delta * parseFloat(part) / 100;
    if (part === 'left' || part === 'top') return 0;
    if (part === 'right' || part === 'bottom') return delta;
    return delta / 2;
  };
  return {left:rect.left + offset(parts[0], rect.width-width), top:rect.top + offset(parts[1], rect.height-height), width, height};
}

function geometry(image) {
  if (!image) return null;
  const style = getComputedStyle(image), bounds = image.getBoundingClientRect();
  const content = {left:bounds.left + image.clientLeft + parseFloat(style.paddingLeft), top:bounds.top + image.clientTop + parseFloat(style.paddingTop),
    width:image.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
    height:image.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)};
  const original = imagePlacement(content, image.naturalWidth, image.naturalHeight, style.objectFit, style.objectPosition);
  return original && {content,original};
}
const inside = (rect,x,y) => x >= rect.left && y >= rect.top && x <= rect.left + rect.width && y <= rect.top + rect.height;

function boardSample(value) {
  return value && ['point','view','drag'].includes(value.action) && typeof value.pinId === 'string' &&
    (value.point == null || (Array.isArray(value.point) && value.point.length === 2 &&
      value.point.every(n => Number.isFinite(n) && n >= 0 && n <= 1)));
}
export function createPresencePeer({presence,topic = 'board',acceptSample = boardSample,
  iceServers = [], RTCPeerConnection: Peer = globalThis.RTCPeerConnection,
  onSample, onAvailability = () => {}}) {
  let self, other, pc, control, motion;
  let sequence = 0, accepted = -1;
  let room = null, name, sample = null, disposed = false;
  const candidates = [];
  // Identities come from the authenticated lobby, never the sample payload.
  function availability(ok) { onAvailability(ok,self,other?.id); }
  function clearPeer() {
    const old = pc;
    pc = control = motion = null;
    old?.close();
    candidates.length = 0;
    other = null; accepted = -1;
    onSample(null); availability(false);
  }
  function send(reliable) {
    const channel = reliable ? control : motion;
    if (channel?.readyState !== 'open' || (!reliable && channel.bufferedAmount > 8192)) return;
    channel.send(JSON.stringify({seq:sequence++, room, peer:self, sample}));
  }
  function attach(channel, connection) {
    if (channel.label === topic+'-state') control = channel;
    else if (channel.label === topic+'-motion') motion = channel;
    else { channel.close(); return; }
    channel.onopen = () => {
      if (pc !== connection) return;
      availability(control?.readyState === 'open'); send(true);
    };
    channel.onmessage = event => {
      if (pc !== connection || typeof event.data !== 'string' || event.data.length > 4096) return;
      let data; try { data = JSON.parse(event.data); } catch { return; }
      if (data.room !== room || data.peer !== other?.id || !Number.isSafeInteger(data.seq) || data.seq <= accepted) return;
      const value = data.sample;
      if (value !== null && !acceptSample(value)) return;
      accepted = data.seq;
      onSample(value && {...value, name:other.name});
    };
    channel.onclose = () => {
      if (pc === connection && channel === control) { onSample(null); availability(false); }
    };
  }
  let signaling = Promise.resolve();
  const off = presence.subscribe(event => {
    if (event.type === 'presence-disconnect' || (event.type === 'presence-left' && other?.id === event.peer)) {
      if (event.type === 'presence-disconnect') self = null;
      clearPeer(); return;
    }
    if (event.type === 'presence-self' && event.room === room) { self = event.id; clearPeer(); return; }
    if (event.type === 'presence-peer' && event.room === room && self && Peer && !pc) {
      other = {id:event.peer, name:event.name};
      let connection;
      try { connection = pc = new Peer({iceServers}); } catch { clearPeer(); return; }
      connection.onicecandidate = e => { if (pc === connection && e.candidate) presence.signal(other.id,{candidate:e.candidate}); };
      connection.ondatachannel = e => { if (pc === connection) attach(e.channel, connection); };
      connection.onconnectionstatechange = () => {
        if (pc !== connection) return;
        if (connection.connectionState === 'connected') availability(control?.readyState === 'open');
        else if (['disconnected','failed','closed'].includes(connection.connectionState)) { onSample(null); availability(false); }
      };
      if (self < other.id) {
        attach(connection.createDataChannel(topic+'-state',{ordered:true}), connection);
        attach(connection.createDataChannel(topic+'-motion',{ordered:false, maxRetransmits:0}), connection);
        void connection.createOffer().then(async offer => {
          if (pc !== connection) return;
          await connection.setLocalDescription(offer);
          if (pc === connection) presence.signal(other.id,{description:connection.localDescription});
        }).catch(() => { if (pc === connection) clearPeer(); });
      }
    } else if (event.type === 'presence-signal' && event.to === self && event.from === other?.id && pc) {
      const connection = pc;
      signaling = signaling.then(async () => {
        if (pc !== connection) return;
        if (event.signal.description) {
          await connection.setRemoteDescription(event.signal.description);
          for (const candidate of candidates.splice(0)) await connection.addIceCandidate(candidate);
          if (event.signal.description.type === 'offer') {
            await connection.setLocalDescription(await connection.createAnswer());
            if (pc === connection) presence.signal(other.id,{description:connection.localDescription});
          }
        } else if (connection.remoteDescription) await connection.addIceCandidate(event.signal.candidate);
        else candidates.push(event.signal.candidate);
      }).catch(() => { if (pc === connection) clearPeer(); });
    }
  });
  let expireTimer;
  const heartbeat = setInterval(() => { send(true); }, 2000);
  // Leave room for the next animation frame before six seconds have elapsed.
  const receiveSample = onSample;
  onSample = value => {
    clearTimeout(expireTimer);
    receiveSample(value);
    if (value) expireTimer = setTimeout(() => { receiveSample(null); }, 5500);
  };
  return {
    scope(nextRoom, nextName) {
      if (room === nextRoom && name === nextName) return;
      sample = null; send(true); self = null; clearPeer();
      room = nextRoom; name = nextName;
      presence.join(room,name);
    },
    publish(value, reliable = true) { if (!disposed) { sample = value; send(reliable); } },
    dispose() {
      if (disposed) return;
      disposed = true; sample = null; send(true); presence.join(null); off();
      clearInterval(heartbeat); clearTimeout(expireTimer); clearPeer();
    },
  };
}

export const createBoardPeer = createPresencePeer;

export function attachBoardPresence({element, getSession, getScope, getName = () => 'Editor', getTitle = id => id, iceServers = []}) {
  const doc = element.ownerDocument, view = doc.defaultView;
  const indicator = doc.createElement('div'), label = doc.createElement('span'), jump = doc.createElement('button');
  indicator.setAttribute('aria-live','polite');
  Object.assign(indicator.style, {position:'fixed',zIndex:'1000',background:'var(--espresso, #231F1B)',color:'var(--parchment, #F3EDE1)',padding:'3px 6px',
    borderRadius:'4px',pointerEvents:'none',transition:'transform 48ms linear',top:'0',left:'0'});
  jump.textContent = 'Jump to pin'; jump.type = 'button'; jump.style.pointerEvents = 'auto';
  indicator.append(label, jump); doc.body.append(indicator); indicator.hidden = true;
  const available = doc.createElement('small');
  available.textContent = 'Live board presence unavailable';
  element.append(available);
  const listeners = [];
  const listen = (target,event,fn,capture=false) => {
    target.addEventListener(event,fn,capture); listeners.push(() => target.removeEventListener(event,fn,capture));
  };
  let peer, session, activeRoom, sample, highlighted, destination, drag, viewing, lastSent = -Infinity, trailing, queued;
  const cardFor = id => Array.from(element.querySelectorAll('[data-pin-id]')).find(card => card.dataset.pinId === id &&
    card.closest('[data-room-board]')?.dataset.roomBoard === activeRoom);
  const cardAt = target => target?.closest?.('[data-pin-id]');
  const cardInBoard = target => {
    const card = cardAt(target);
    return activeRoom && card?.closest('[data-room-board]')?.dataset.roomBoard === activeRoom ? card : null;
  };
  function render() {
    highlighted?.style.removeProperty('outline'); destination?.style.removeProperty('border-top');
    highlighted = destination = null;
    indicator.hidden = !sample || !activeRoom;
    if (indicator.hidden) return;
    const card = cardFor(sample.pinId);
    const rect = card?.getBoundingClientRect();
    // An independently scrolling side panel can clip a card inside the viewport.
    let clip = {left:0, top:0, right:view.innerWidth, bottom:view.innerHeight};
    for (let node = card?.parentElement; node; node = node.parentElement) {
      const css = view.getComputedStyle(node);
      if (/(auto|scroll|hidden|clip)/.test(css.overflow + css.overflowY + css.overflowX)) {
        const b = node.getBoundingClientRect();
        clip = {left:Math.max(clip.left,b.left), top:Math.max(clip.top,b.top), right:Math.min(clip.right,b.right), bottom:Math.min(clip.bottom,b.bottom)};
      }
    }
    const visible = rect && rect.right > clip.left && rect.left < clip.right && rect.bottom > clip.top && rect.top < clip.bottom;
    const verb = {point:'is pointing at',view:'is viewing',drag:'is moving'}[sample.action];
    label.textContent = sample.name + ' ' + verb + ' ' + (card?.querySelector('img')?.alt || getTitle(sample.pinId)) + ' ';
    jump.hidden = Boolean(visible);
    let x, y;
    if (!visible) {
      const bounds = element.getBoundingClientRect();
      x = Math.max(4,bounds.left+4); y = Math.max(4,bounds.top+4);
    } else {
      x = Math.max(rect.left,clip.left); y = Math.max(rect.top,clip.top);
      const image = geometry(card.querySelector('img'));
      let imagePoint = false;
      if (sample.action === 'point' && sample.point && image) {
        const px = image.original.left + sample.point[0]*image.original.width;
        const py = image.original.top + sample.point[1]*image.original.height;
        if (inside(image.content,px,py) && px >= clip.left && px < clip.right && py >= clip.top && py < clip.bottom) {
          x = px; y = py; imagePoint = true;
        }
      }
      if (!imagePoint) { highlighted = card; card.style.outline = '2px solid var(--terracotta, #B34420)'; }
    }
    if (sample.action === 'drag' && sample.beforePinId) {
      destination = cardFor(sample.beforePinId);
      if (destination) destination.style.borderTop = '3px solid var(--terracotta, #B34420)';
    }
    indicator.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';
  }
  jump.onclick = () => {
    if (!sample) return;
    element.dispatchEvent(new CustomEvent('turnkey:reveal-pin',{detail:{pinId:sample.pinId}}));
    cardFor(sample.pinId)?.scrollIntoView({block:'center'}); render();
  };
  let lastLocal = null;
  function publish(value, reliable = true) {
    clearTimeout(trailing); queued = null;
    if (value === null && lastLocal === null) return;
    lastLocal = value;
    if (reliable) { peer?.publish(value,true); return; }
    queued = value;
    const dispatch = () => { lastSent = performance.now(); peer?.publish(queued,false); queued = null; };
    const delay = 50 - (performance.now()-lastSent);
    if (delay <= 0) dispatch(); else trailing = setTimeout(dispatch, delay);
  }
  function refresh() {
    const scope = getScope(), next = getSession();
    if (next !== session) {
      peer?.dispose(); session = next;
      peer = session ? createBoardPeer({presence:session.presence, iceServers,
        onSample:value => { sample = value; render(); }, onAvailability:ok => { available.hidden = ok || !activeRoom; }}) : null;
    }
    const room = !doc.hidden && scope && session ? scope.roomId : null;
    if (activeRoom !== room) { activeRoom = room; drag = viewing = null; publish(null); available.hidden = !room; }
    peer?.scope(room, getName());
    render();
  }
  listen(element,'pointermove', event => {
    if (drag || viewing) return;
    const card = cardInBoard(event.target);
    if (!card) { publish(null); return; }
    const image = geometry(card.querySelector('img')), x = event.clientX, y = event.clientY;
    const point = image && inside(image.content,x,y) && inside(image.original,x,y)
      ? [(x-image.original.left)/image.original.width,(y-image.original.top)/image.original.height] : null;
    publish({action:'point',pinId:card.dataset.pinId,point},false);
  });
  listen(element,'pointerleave', () => { if (!drag && !viewing) publish(null); });
  listen(element,'turnkey:pin-view', event => { viewing = event.detail?.pinId; publish(viewing ? {action:'view',pinId:viewing} : null); });
  listen(element,'dragstart', event => { drag = cardInBoard(event.target)?.dataset.pinId; if (drag) publish({action:'drag',pinId:drag}); });
  let before = null;
  listen(element,'dragover', event => {
    if (!drag) return;
    const target = cardInBoard(event.target)?.dataset.pinId ?? null;
    if (before !== target) { before = target; publish({action:'drag',pinId:drag,beforePinId:before}); }
  });
  listen(element,'dragend', () => { drag = before = null; publish(null); });
  listen(doc,'visibilitychange',refresh);
  listen(doc,'scroll',render,true); listen(view,'resize',render);
  refresh();
  return {refresh, dispose() {
    clearTimeout(trailing); peer?.dispose(); for (const off of listeners) off(); indicator.remove(); available.remove();
  }};
}

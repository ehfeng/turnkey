import {sourcePreviewUrl} from './authored-stage.mjs';
function element(tag, text) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

export function revisionSummary(revision, roomId) {
  const summaries = (revision.summaries ?? []).filter(row => !roomId || !row.roomId || row.roomId === roomId);
  return summaries.map(row => row.text).join(' ') || revision.intent || revision.message || 'No recorded summary.';
}

const shortId = id => id.slice(0, 12);

export function showRevisionNeighbors(host, revision, neighbors, href, heads) {
  host.replaceChildren();
  const names = id => heads.filter(head => head.headRevisionId === id).map(head => head.name);
  for (const [title, versions] of [['Parents', neighbors.parents], ['Selected revision', [revision]], ['Children', neighbors.children]]) {
    if (!versions.length) continue;
    const list = element('ul');
    for (const entry of versions) {
      const item = element('li');
      const label = [entry.intent || entry.message, ...names(entry.id), shortId(entry.id)].filter(Boolean).join(' · ');
      const link = element('a', label);
      link.href = href({revision:entry.id, pane:'versions'});
      if (entry.id === revision.id) link.setAttribute('aria-current', 'page');
      item.append(link);
      list.append(item);
    }
    host.append(element('h3', title), list);
  }
}

export function showBranchTree(host, graph, href, selectedId) {
  const descendants = new Map(), labels = new Map();
  const addLabel = (id, label) => labels.set(id, [...(labels.get(id) ?? []), label]);
  for (const head of graph.branches) addLabel(head.headRevisionId, head.name);
  for (const checkpoint of graph.checkpoints) addLabel(checkpoint.revisionId, checkpoint.name);
  for (const node of graph.nodes) {
    const ancestor = node.ancestors[0];
    const children = descendants.get(ancestor) ?? [];
    children.push(node);
    descendants.set(ancestor, children);
  }
  function append(parent, node, depth) {
    const item = element('li'), link = element('a', labels.get(node.id)?.join(' · ') || node.label || shortId(node.id));
    link.href = href({revision:node.id, pane:'versions'});
    link.title = node.id;
    if (node.id === selectedId) link.setAttribute('aria-current','page');
    item.append(link);
    for (const other of node.ancestors.slice(1)) {
      const merged = element('a', labels.get(other)?.join(' · ') || shortId(other));
      merged.href = href({revision:other, pane:'versions'});
      item.append(' · merged from ', merged);
    }
    parent.append(item);
    if (descendants.has(node.id)) {
      const list = element('ul');
      if (depth > 2) list.className = 'compact-branch';
      item.append(list);
      for (const child of descendants.get(node.id)) append(list, child, depth + 1);
    }
  }
  host.replaceChildren();
  for (const node of descendants.get(undefined) ?? []) append(host, node, 0);
}

function validPose(pose) {
  return [pose?.position,pose?.target].every(vector => Array.isArray(vector) && vector.length === 3 && vector.every(Number.isFinite)) &&
    Number.isFinite(pose.zoom) && pose.zoom > 0 && pose.zoom <= 1000;
}

export function initialComparisonBranches(heads,target) {
  const complete=heads.filter(head=>head.completeness!=='source-only');
  const selectable=complete.length ? complete : heads;
  return [...selectable.filter(head=>head.name!==target),...selectable.filter(head=>head.name===target)].slice(0,3).map(head=>head.name);
}

export function createProjectComparison({dialog, request, root, href, prepare, remove}) {
  const cards = dialog.querySelector('#comparison-cards');
  const feedback = dialog.querySelector('#comparison-status');
  const rooms = dialog.querySelector('#compare-room');
  let snapshot, choices = [], generation = 0, syncing = false, sharedPose;
  const views = new Set();

  function closeViews() {
    generation++;
    for (const view of views) view.dispose?.();
    views.clear();
    cards.replaceChildren();
  }
  function share(pose, sender) {
    if (syncing || !validPose(pose)) return;
    syncing = true;
    sharedPose = pose;
    try {
      for (const view of views) if (view !== sender) view.apply?.(pose);
    } finally { syncing = false; }
  }
  function sourceMessage(event) {
    const view = [...views].find(v => v.frame && v.frame.contentWindow === event.source);
    if (!view || event.data?.type !== 'turnkey.compare.camera' || !validPose(event.data.pose)) return;
    if (!view.ready && !event.data.ready) return;
    view.ready = true;
    if (event.data.ready && sharedPose) view.apply(sharedPose);
    else share(event.data.pose, view);
  }
  window.addEventListener('message', sourceMessage);
  function addSourceView(viewport, url, name, room) {
    const target = new URL(url, location.href);
    if (!['http:', 'https:'].includes(target.protocol)) throw new Error('The retained preview URL is unavailable.');
    target.searchParams.set('scope', room ? 'room/' + room : 'house');
    target.searchParams.set('view', 'perspective');
    target.searchParams.set('compareCamera', '1');
    target.searchParams.set('floorNavigation', 'off');
    const frame = element('iframe');
    frame.title = 'Design preview for ' + name;
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.src = target.href;
    const view = {frame, apply:pose => frame.contentWindow?.postMessage({type:'turnkey.compare.setCamera', pose}, '*')};
    views.add(view);
    viewport.append(frame);
  }
  async function addNativeView(viewport, state, room, version, status) {
    const {createProjectStage} = await import('./project-stage.mjs');
    if (version !== generation) return;
    const stage = createProjectStage(viewport, {assetBase:root + '/blobs/'});
    try {
      await stage.update(state, room);
      if (version !== generation) { stage.dispose(); return; }
      // Fit one option, then keep the exact same camera across every other option.
      stage.fit(room);
      if (sharedPose) stage.applyPose(sharedPose);
      else sharedPose = stage.readPose();
      const view = {apply:pose => stage.applyPose(pose), dispose:() => stage.dispose()};
      views.add(view);
      stage.onFrame(() => share(stage.readPose(), view));
      if (!stage.status().complete) status.textContent = 'Some geometry is unavailable for this revision.';
    } catch (error) { stage.dispose(); throw error; }
  }
  function button(label, fn) {
    const node = element('button', label);
    node.onclick = async () => {
      node.disabled = true;
      try { await fn(); }
      catch (error) { feedback.textContent = error.message; }
      finally { node.disabled = false; }
    };
    return node;
  }
  async function showCard(slot, available, version, room) {
    const head = available.find(entry => entry.name === choices[slot]);
    const card = element('article'), select = element('select'), label = element('label','Option ' + (slot + 1));
    card.className = 'comparison-card';
    for (const entry of available) {
      const option = new Option(entry.name + (entry.completeness==='source-only' ? ' (history only)' : ''), entry.name);
      option.disabled = choices.some((selected, i) => i !== slot && selected === entry.name);
      select.add(option);
    }
    select.value = head.name;
    select.onchange = () => {
      const focused = select.matches(':focus');
      choices[slot] = select.value;
      draw();
      if (focused) cards.children[slot]?.querySelector('select')?.focus({preventScroll:true});
    };
    label.append(select);
    const viewport = element('div'), status = element('p','Loading preview…');
    viewport.className = 'comparison-view';
    card.append(label, viewport, status);
    cards.append(card);
    try {
      const revision = await request('/revisions/' + encodeURIComponent(head.headRevisionId));
      if (generation !== version) return;
      const link = element('a', 'Open revision ' + shortId(revision.id));
      link.href = href({revision:revision.id, room});
      const summary = element('p', revisionSummary(revision, room));
      status.replaceChildren();
      card.append(summary, link);
      const actions = element('div');
      actions.className = 'actions';
      if (snapshot.canEdit && revision.completeness!=='source-only' && head.name !== snapshot.target && snapshot.target &&
          available.find(row=>row.name===snapshot.target)?.completeness!=='source-only') {
        actions.append(button('Accept into ' + snapshot.target, async () => {
          await prepare(head, snapshot.targetHead);
          dialog.close();
        }));
      }
      if (snapshot.canEdit && head.name !== snapshot.defaultBranch) {
        actions.append(button('Delete ' + head.name, async () => {
          if (!confirm('Delete branch “' + head.name + '”? Saved revisions and checkpoints remain available.')) return;
          await remove(head);
          dialog.close();
        }));
      }
      card.append(actions);
      const sourceUrl = sourcePreviewUrl(revision.state.source?.build,root);
      if (sourceUrl) addSourceView(viewport, sourceUrl, head.name, room);
      else if (room && !revision.state.model?.rooms.some(entry => entry.id === room)) status.textContent = 'This room is absent from this revision.';
      else if (revision.state.model) await addNativeView(viewport, revision.state, room, version, status);
      else status.textContent = 'Open the retained revision to inspect its original design.';
    } catch (error) { if (generation === version) status.textContent = error.message; }
  }
  function draw() {
    closeViews();
    feedback.textContent = '';
    const version = generation;
    for (let i = 0; i < choices.length; i++) void showCard(i, snapshot.heads, version, rooms.value);
  }
  rooms.onchange = () => { sharedPose = undefined; draw(); };
  dialog.querySelector('#close-comparison').onclick = () => dialog.close();
  dialog.addEventListener('close', () => { const pose=sharedPose; closeViews(); snapshot?.onClose?.(pose,rooms.value); });
  return {
    open(options) {
      snapshot = options;
      choices = options.initialChoices ?? initialComparisonBranches(options.heads,options.target);
      rooms.replaceChildren(...options.rooms.map(room => new Option(room.name, room.id)));
      rooms.value = options.room;
      sharedPose = validPose(options.initialPose) ? options.initialPose : undefined;
      dialog.showModal();
      draw();
    },
    dispose() { window.removeEventListener('message', sourceMessage); closeViews(); }
  };
}

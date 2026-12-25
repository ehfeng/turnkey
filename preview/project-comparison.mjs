import {sourcePreviewUrl} from './authored-stage.mjs';
import {addDialogShortcut} from './keyboard-hints.mjs';
function element(tag, text) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

function revisionSummary(revision, roomId) {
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
      const label = [entry.intent || entry.message, ...names(entry.id)].filter(Boolean).join(' · ');
      const link = element('a', label);
      if (label) link.append(' · ');
      link.append(element('code', shortId(entry.id)));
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

export async function comparisonBranchList(request) {
  try { return await request('/branches?includeComparison=true'); }
  catch (error) {
    // Earlier project services reject unknown tool arguments during upgrades.
    if (error.status !== 400) throw error;
    return request('/branches');
  }
}

const changedRoom = (head, room) => Boolean(room && head.comparison?.roomIds?.includes(room));
const created = head => Date.parse(head.comparison?.createdAt) || 0;

export function comparisonHeads({heads, target, targetHead, completeness}, room) {
  let current = heads.find(head => head.name === target && head.headRevisionId === targetHead);
  if (!current) {
    // Never substitute the latest branch head for a checkpoint or a stale view.
    let name = 'Current view · ' + targetHead.slice(0, 8);
    while (heads.some(head => head.name === name)) name += ' (selected)';
    current = {name, headRevisionId:targetHead, completeness, pinned:true};
  }
  const others = heads.filter(head => head !== current);
  others.sort((a, b) =>
    Number(a.completeness === 'source-only') - Number(b.completeness === 'source-only') ||
    Number(changedRoom(b, room)) - Number(changedRoom(a, room)) || created(b) - created(a));
  return [current, ...others];
}

export function initialComparisonBranches(ordered, limit = 3) {
  const selected = [], seen = new Set();
  for (const head of ordered) {
    if (seen.has(head.headRevisionId) || (selected.length && head.completeness === 'source-only')) continue;
    selected.push(head.name);
    seen.add(head.headRevisionId);
    if (selected.length === limit) break;
  }
  // Keep the picker usable when the only alternatives are aliases or archives.
  if (selected.length === 1 && ordered.length > 1) selected.push('');
  return selected;
}

export function createProjectComparison({dialog, request, root, href, prepare, remove}) {
  const cards = dialog.querySelector('#comparison-cards');
  const feedback = dialog.querySelector('#comparison-status');
  const rooms = dialog.querySelector('#compare-room');
  let snapshot, manual, choices = [], generation = 0, syncing = false, sharedPose;
  const views = new Set();

  function closeViews() {
    generation++;
    // A stage releases its WebGL context once its canvas has left the page.
    cards.replaceChildren();
    for (const view of views) view.dispose?.();
    views.clear();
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
    if (!head) select.add(new Option('Choose an alternative', ''));
    const groups = new Map();
    for (const entry of available) {
      const group = entry === available[0] ? 'Current view' : entry.completeness === 'source-only' ? 'History only'
        : changedRoom(entry, room) ? 'Changed this room' : 'Other branches';
      if (!groups.has(group)) {
        const node = element('optgroup');
        node.label = group;
        groups.set(group, node);
        select.append(node);
      }
      const option = new Option(entry.name, entry.name);
      option.disabled = choices.some((selected, i) => i !== slot && selected === entry.name);
      groups.get(group).append(option);
    }
    select.value = choices[slot];
    select.onchange = () => {
      const focused = select.matches(':focus');
      manual = true;
      choices[slot] = select.value;
      draw();
      if (focused) cards.children[slot]?.querySelector('select')?.focus({preventScroll:true});
    };
    label.append(select);
    card.append(label);
    cards.append(card);
    if (!head) return;
    const viewport = element('div'), status = element('p','Loading preview…');
    viewport.className = 'comparison-view';
    card.append(viewport, status);
    try {
      const revision = await request('/revisions/' + encodeURIComponent(head.headRevisionId));
      if (generation !== version) return;
      const link = element('a', 'Open revision ');
      link.append(element('code', shortId(revision.id)));
      link.href = href({revision:revision.id, room});
      const summary = element('p', revisionSummary(revision, room));
      status.replaceChildren();
      card.append(summary, link);
      const actions = element('div');
      actions.className = 'actions';
      const current = available[0];
      if (snapshot.canEdit && !current.pinned && current.completeness !== 'source-only' &&
          revision.completeness !== 'source-only' && revision.id !== current.headRevisionId) {
        actions.append(button('Accept into ' + snapshot.target, async () => {
          await prepare(head, snapshot.targetHead);
          dialog.close();
        }));
      }
      if (snapshot.canEdit && !head.pinned && head.name !== snapshot.defaultBranch) {
        actions.append(button('Delete ' + head.name, async () => {
          if (!confirm('Delete branch “' + head.name + '”? Saved revisions and checkpoints remain available.')) return;
          await remove(head);
          dialog.close();
        }));
      }
      card.append(actions);
      const sourceUrl = sourcePreviewUrl(revision.state.source?.build,root);
      if (revision.completeness === 'source-only') {
        viewport.remove();
        status.textContent = 'History only. No 3D preview was saved.';
      } else if (sourceUrl) addSourceView(viewport, sourceUrl, head.name, room);
      else if (room && !revision.state.model?.rooms.some(entry => entry.id === room)) status.textContent = 'This room is absent from this revision.';
      else if (revision.state.model) await addNativeView(viewport, revision.state, room, version, status);
      else status.textContent = 'Open the retained revision to inspect its original design.';
    } catch (error) { if (generation === version) status.textContent = error.message; }
  }
  function draw() {
    closeViews();
    feedback.textContent = '';
    const version = generation;
    const available = comparisonHeads(snapshot, rooms.value);
    if (!manual) choices = initialComparisonBranches(available, snapshot.limit);
    for (let i = 0; i < choices.length; i++) void showCard(i, available, version, rooms.value);
  }
  rooms.onchange = () => { sharedPose = undefined; draw(); };
  const close = dialog.querySelector('#close-comparison');
  addDialogShortcut(dialog, close, 'workspace.comparison-close');
  close.onclick = () => dialog.close();
  dialog.addEventListener('close', () => { const pose=sharedPose; closeViews(); snapshot?.onClose?.(pose,rooms.value); });
  return {
    open(options) {
      snapshot = options;
      manual = false;
      rooms.replaceChildren(...options.rooms.map(room => new Option(room.name, room.id)));
      rooms.value = options.room;
      sharedPose = validPose(options.initialPose) ? options.initialPose : undefined;
      dialog.showModal();
      draw();
    },
    dispose() { window.removeEventListener('message', sourceMessage); closeViews(); }
  };
}

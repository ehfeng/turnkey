import {readComparisonPair} from '../shared/saved-view.mjs';
import { decisionFields, readDecision } from './proposal-decision.mjs';
import { createAuthoredStage, sourcePreviewUrl } from './authored-stage.mjs';
import { addDialogShortcut, createShowHintsButton } from './keyboard-hints.mjs';
import { sourceEditReview } from './source-edit-review.mjs';
import { comparisonBranchList, createProjectComparison, showBranchTree, showRevisionNeighbors } from './project-comparison.mjs';
import { reviewDesignChanges } from '../shared/revision-annotation.mjs';
import packageInfo from '../package.json' with { type: 'json' };
import { createHouseModelDraft } from '../lib/house-model.mjs';
import { applyModelOperations, getModelRoomContext } from '../shared/project-model.mjs';
import { mountModelControls } from './model-controls.mjs';
import { mountProjectBoards, attachFloorPlanMapper } from './project-room-boards.mjs';
import { attachWalkthroughPresence } from './walkthrough-presence.mjs';
import { attachBoardPresence } from './board-presence.mjs';
import { showProjectMaterials } from './project-materials.mjs';
import { watchMain } from './watch-main.mjs';
import { createBranchSession } from './branch-session.mjs';

const el = (id) => document.getElementById(id);
const authoredStage = createAuthoredStage(el('authored-stage'));
el('model-info').after(createShowHintsButton());
const page = new URL(location.href);
const projectId = page.searchParams.get('projectId');
const hostedReadOnly = document.querySelector('meta[name="turnkey-workspace-mode"]')?.content === 'read-only';
const root = '/api/projects/' + encodeURIComponent(projectId);
const branch = page.searchParams.get('branch') || 'main';
const checkpointId = page.searchParams.get('checkpoint');
const exactId = page.searchParams.get('revision');
const historical = Boolean(checkpointId || exactId);
const enc = encodeURIComponent;
const notice = (message) => {
  el('status').textContent = message;
};
const makeId = () => crypto.randomUUID();
let auth,
  session,
  revision,
  branches = [],
  mainHead,
  defaultBranch = 'main',
  pending = [],
  modelDraft,
  stage,
  plan,
  historyCursor,
  dirty = false,
  saving = false,
  changingDraft = false;
let correcting = null;
let draftBase,
  roomId = page.searchParams.get('room') || /^room\/(.+)$/.exec(page.searchParams.get('scope'))?.[1] || '';
let boards,
  presence,
  controls,
  walkthrough,
  exactViewerAvailable = true;
// Download the renderer while the project opens. Its module is only needed
// when the selected revision actually has a house model.
const stageModule = import('./project-stage.mjs');
stageModule.catch(() => {}); // showModel reports renderer failures in the model pane.
let pendingDisplays = 0;
let renderTail = Promise.resolve(),
  historyGeneration = 0;
const metaRequests = new Map();

async function request(path, options = {}) {
  const response = await fetch(root + path, { credentials: 'same-origin', ...options });
  const result = await response.json();
  if (!response.ok)
    throw Object.assign(new Error(result.error?.message ?? result.error ?? 'Project request failed.'), {
      status: response.status,
      code: result.error?.code,
      details: result.error?.details,
    });
  return result;
}
async function write(path, body) {
  const key = JSON.stringify([path, body]);
  if (!metaRequests.has(key)) metaRequests.set(key, makeId());
  const result = await request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Turnkey-Editor': enc(auth.editorId) },
    body: JSON.stringify({ ...body, operationId: metaRequests.get(key) }),
  });
  metaRequests.delete(key);
  return result;
}
function href(selector) {
  const url = new URL(location.href);
  if (selector.branch || selector.revision || selector.checkpoint) url.pathname = '/design.html';
  if (roomId) url.searchParams.set('room', roomId);
  else url.searchParams.delete('room');
  for (const key of ['revision', 'branch', 'checkpoint', 'turnkeyTypography', 'scope', 'compareTo', 'side', 'camera']) url.searchParams.delete(key);
  for (const [key, value] of Object.entries(selector)) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  return url.href;
}
function updateLatestMain() {
  const link = el('latest-main');
  const known = Boolean(mainHead && revision);
  const current = branch === 'main' && (!historical || revision?.id === mainHead);
  el('main-status').hidden = !known || !current;
  link.hidden = !known || current;
  if (link.hidden) return;
  const query = new URLSearchParams({ projectId, branch: 'main' });
  if (roomId) {
    if (hostedReadOnly) query.set('scope', 'room/' + roomId);
    else query.set('room', roomId);
  }
  link.href = (hostedReadOnly ? '/?' : '/design.html?') + query;
}
function selectOptions(select, entries, selected) {
  const keep = selected ?? select.value;
  select.replaceChildren(...entries.map(([name, id]) => new Option(name, id)));
  if (entries.some((row) => row[1] === keep)) select.value = keep;
}
function linkList(target, rows) {
  target.replaceChildren(
    ...rows.map(([name, url]) => {
      const link = document.createElement('a'),
        item = document.createElement('li');
      link.href = url;
      link.textContent = name;
      item.append(link);
      return item;
    }),
  );
}
function action(id, fn, event = 'click') {
  el(id).addEventListener(event, async (e) => {
    e.preventDefault();
    try {
      await fn(e.currentTarget);
    } catch (error) {
      notice(error.message);
    }
  });
}
function showModel(state, { fit = false, room, trial = dirty } = {}) {
  pendingDisplays++;
  renderTail = renderTail
    .catch(() => {})
    .then(async () => {
      if (room !== undefined && room !== roomId) return;
      const preview = sourcePreviewUrl(state?.source?.build,root);
      const authored = authoredStage.show(trial ? null : preview, roomId);
      if (el('stage').hidden !== authored) {
        el('stage').hidden = authored;
        el('walkthrough').hidden = authored || !walkthrough;
        walkthrough?.refresh();
      }
      if (authored) {
        el('model-info').textContent = 'Verified source build · ' + (roomId || 'Whole house');
        return;
      }
      if (!stage && state?.model) {
        const { createProjectStage } = await stageModule;
        stage = createProjectStage(el('stage'), { assetBase: root + '/blobs/', floorNavigation: true });
      }
      // A queued room selection may have been superseded while meshes loaded.
      if (room !== undefined && room !== roomId) return;
      const selectedRoom = roomId;
      if (stage && state?.model) {
        await stage.update(state, selectedRoom, {
          fitView: fit,
          onShell: () => {
            if (selectedRoom === roomId) updateModelInfo(state, true);
          },
        });
        if (selectedRoom === roomId) updateModelInfo(state);
      }
    }).finally(() => { pendingDisplays--; });
  renderTail.catch((error) => {
    el('model-info').textContent = 'Model display unavailable. ' + error.message;
  });
  return renderTail;
}
function updateForm(state) {
  const sourceView=Boolean(state.source);
  el('editing').classList.toggle('source-design',sourceView);
  el('edit-title').textContent=sourceView?'Furniture and fixtures':'Model edits';
  const rooms = state.model?.rooms ?? [];
  const allRooms = new Map(rooms.map((r) => [r.id, r.name]));
  for (const floor of state.boards?.floorPlans ?? [])
    for (const r of floor.rooms ?? []) if (!allRooms.has(r.id)) allRooms.set(r.id, r.name);
  selectOptions(el('room'), [['Whole house', ''], ...[...allRooms].map(([id, name]) => [name, id])], roomId);
  roomId = el('room').value;
  updateLatestMain();
  for (const select of [el('add-wall').elements.room, el('footprint').elements.id])
    selectOptions(
      select,
      rooms.map((r) => [r.name, r.id]),
      roomId || undefined,
    );
  const hostRoom = rooms.find((r) => r.id === el('footprint').elements.id.value);
  el('footprint').elements.polygon.placeholder = hostRoom?.polygonMm
    ? JSON.stringify(hostRoom.polygonMm)
    : '[[0,0],[3500,0],[3500,2000],[0,2000]]';
  renderRecords(state);
  walkthrough?.refresh();
  controls?.refresh();
  const walls = (state.model?.walls ?? []).filter((w) => !roomId || w.roomIds.includes(roomId));
  for (const form of ['wall-edit', 'window-edit']) {
    const choices = el(form).querySelector('select');
    selectOptions(
      choices,
      walls.map((w) => [w.name ?? w.id, w.id]),
    );
    el(form).hidden = !walls.length;
  }
  const wall = walls.find((w) => w.id === el('wall-edit').elements.id.value);
  if (wall) {
    el('wall-edit').elements.x.value = wall.endMm[0];
    el('wall-edit').elements.y.value = wall.endMm[1];
  }
  updateModelInfo(state);
}
function updateModelInfo(state, loadingDetails = false) {
  const walls = state.model?.walls.filter(w => !roomId || w.roomIds.includes(roomId)) ?? [];
  const missing = stage?.isDisplaying(state, roomId) ? stage.status() : null;
  if (authoredStage.visible()) { el('model-info').textContent = 'Verified source build · ' + (roomId || 'Whole house'); return; }
  const count = (n, noun) => n + ' ' + noun + (n === 1 ? '' : 's');
  const parts = state.model ? [count(state.model.rooms.length, 'room'), count(walls.length, 'wall') + ' in view'] : ['This version uses its original viewer.'];
  if (loadingDetails) parts.push('Loading model details…');
  if (missing?.unavailableAssetIds.length) parts.push(count(missing.unavailableAssetIds.length, 'asset') + ' unavailable in this version');
  if (missing?.unmeasuredRoomIds.length) parts.push(count(missing.unmeasuredRoomIds.length, 'unmeasured room'));
  if (state.source) parts.unshift('Local model edits · review to rebuild the authored design');
  el('model-info').textContent = parts.join(' · ');
}
const currentState = () => modelDraft?.readOnlyState() ?? revision?.state;
function refreshButtons() {
  el('editing').hidden = historical || !auth?.canEdit || !revision?.state?.model || Boolean(plan);
  el('merging').hidden = historical || !auth?.canEdit || branches.length < 2;
  for (const id of ['checkpoint', 'branch']) el(id).hidden = !auth?.canEdit;
  el('save').textContent = correcting ? 'Submit corrected edits' : currentState()?.source ? 'Review edits' : 'Save edits';
  el('save').disabled = !dirty || saving || changingDraft;
  el('undo').disabled = !dirty || saving;
  el('checkpoint').querySelector('button').disabled = Boolean(pending.length) || dirty || changingDraft;
  el('branch').querySelector('button').disabled = dirty || Boolean(pending.length);
  el('merge').querySelector('button').disabled = dirty || Boolean(pending.length);
  el('restore').hidden = !historical || !auth?.canEdit;
}
function showPending() {
  const list = el('pending').querySelector('ul');
  list.replaceChildren();
  el('pending').hidden = !pending.length;
  for (const item of pending) {
    const li = document.createElement('li');
    li.textContent = item.conflict?.message ?? 'Waiting to save ' + item.request.edits.length + ' edit(s).';
    if (item.conflict) {
      const details = document.createElement('pre');
      details.textContent = JSON.stringify(item.request.edits, null, 2);
      const button = document.createElement('button');
      button.textContent = 'Discard this submission';
      button.onclick = async () => {
        await session.discard(item.request.operationId);
      };
      const edits = document.createElement('textarea');
      edits.value = JSON.stringify(item.request.edits, null, 2);
      edits.setAttribute('aria-label', 'Corrected edits');
      edits.rows = 4;
      const revise = document.createElement('button');
      revise.textContent = 'Preview correction';
      revise.onclick = async () => {
        try {
          if (dirty || changingDraft || saving) throw new Error('Finish the current draft first.');
          const current = session.state();
          modelDraft = null;
          displayRevision({ ...current, pending: [] });
          pending = current.pending;
          showPending();
          await trial(JSON.parse(edits.value));
          correcting = item.request.operationId;
          refreshButtons();
        } catch (error) {
          notice(error.message);
        }
      };
      li.append(details, edits, revise, button);
    }
    list.append(li);
  }
  refreshButtons();
}
function displayRevision({ revision: next, pending: queue = [] }) {
  if (!next) return;
  el('workspace').hidden = false;
  const oldId = revision?.id;
  const pendingChanged = JSON.stringify(queue) !== JSON.stringify(pending);
  revision = next;
  if (hostedReadOnly) showProjectMaterials(el('project-materials'),root,next);
  pending = queue;
  showPending();
  boards?.refresh();
  presence?.refresh?.();
  if (oldId === next.id && !pendingChanged && modelDraft) return;
  el('revision').textContent =
    (historical ? 'Viewing saved revision ' : 'Current branch revision ') + next.id;
  if ((dirty || saving || changingDraft) && modelDraft) return;
  if (plan) return;
  let state = next.state;
  if (state.model) {
    for (const item of pending) {
      if (item.conflict) break;
      try {
        state = applyModelOperations(state, item.request.edits);
      } catch {
        break;
      }
    }
  }
  draftBase = next.id;
  modelDraft = state.model
    ? createHouseModelDraft({
        state,
        baseRevisionId: next.id,
        branch,
        immutableRenderer: true,
        isDisplayed: (state) => !pendingDisplays && stage?.canCapture(state, roomId),
        render: (state) => showModel(state, {trial:true}),
        waitForFrame: () => new Promise((resolve) => requestAnimationFrame(resolve)),
        capture: () => stage?.capture(),
      })
    : null;
  updateForm(state);
  void showModel(currentState(), { fit: !oldId });
  if (oldId !== next.id && !el('version-pane').hidden) void Promise.all([readHistory(), refreshTree()]).catch(e => notice(e.message));
  refreshButtons();
}
async function trial(operations) {
  if (!modelDraft || saving || changingDraft || plan || historical || !auth.canEdit)
    throw new Error('Open an editable branch first.');
  if (sourceReview?.load()?.submitting) throw new Error('Resume the submitted design review before editing again.');
  changingDraft = true;
  refreshButtons();
  try {
    await modelDraft.apply(operations, { receiptOnly: true });
    dirty = true;
    if (operations.every(op => op.type === 'move_furniture' && !('roomId' in op.pose))) controls?.refresh();
    else updateForm(currentState());
    notice('Previewing unsaved edits.');
  } finally {
    changingDraft = false;
    refreshButtons();
    if (!dirty && session && revision?.id !== draftBase) {
      modelDraft = null;
      displayRevision(session.state());
    }
  }
}
function showBranches(branchList) {
  branches = branchList.branches;
  mainHead = branches.find((item) => item.name === 'main')?.headRevisionId;
  updateLatestMain();
  defaultBranch = branchList.defaultBranch ?? 'main';
  el('compare-options').hidden = !historical && branches.length < 2;
  const items = branches.slice().sort((a,b) =>
    Number(a.completeness === 'source-only') - Number(b.completeness === 'source-only')
  ).map((b) => [b.name + (b.completeness === 'source-only' ? ' (history only)' : ''), b.name]);
  selectOptions(
    el('branches'),
    historical ? [['Saved version', ''], ...items] : items,
    historical ? '' : branch,
  );
  el('branches').disabled = false;
  selectOptions(
    el('merge').elements.source,
    items.filter(([, id]) => id !== branch),
  );
  selectOptions(el('restore').elements.target, items, branch);
  refreshButtons();
}
async function refreshLists() {
  const [branchList, checkpointList] = await Promise.all([request('/branches'), request('/checkpoints')]);
  showBranches(branchList);
  linkList(
    el('checkpoints'),
    checkpointList.checkpoints.map((cp) => [cp.name, href({ checkpoint: cp.id })]),
  );
  await refreshRestore();
}
let treeTicket = 0;
async function refreshTree() {
  if (!revision || el('version-pane').hidden) return;
  const ticket = ++treeTicket, selected = revision;
  const [graph, neighbors] = await Promise.all([
    request('/branch-tree'), request('/revisions/' + enc(selected.id) + '/neighbors'),
  ]);
  if (ticket !== treeTicket || revision.id !== selected.id) return;
  showBranchTree(el('branch-heads'), graph, href, selected.id);
  showRevisionNeighbors(el('revision-neighbors'), selected, neighbors, href, graph.branches);
}
const comparison = createProjectComparison({
  dialog:el('comparison'), request, root, projectId, href,
  async prepare(source, targetHead) {
    if (dirty || pending.length || !revision || historical || revision.id !== targetHead) {
      throw new Error('The target has changed or has pending edits. Reopen the comparison from the saved target.');
    }
    const prepared = await write('/merge-plans', {targetBranch:branch, sourceBranch:source.name,
      expectedSourceHeadRevisionId:source.headRevisionId, expectedTargetHeadRevisionId:targetHead});
    document.querySelector('[data-pane="version-pane"]').click();
    await showPlan(prepared);
    el('plan').scrollIntoView({block:'nearest'});
  },
  async remove(source) {
    if (dirty || pending.length) throw new Error('Save or discard pending edits first.');
    await write('/branches/delete', {branch:source.name, expectedHeadRevisionId:source.headRevisionId});
    if (!historical && branch === source.name) {
      location.assign(href({revision:source.headRevisionId, pane:'versions'}));
      return;
    }
    await refreshLists();
    await refreshTree();
    notice('Deleted ' + source.name + '. Its saved revisions are available in history.');
  },
});
function openComparison(pair) {
  comparison.open({
    heads:branches, defaultBranch, target:historical ? null : branch, targetHead:revision.id, completeness:revision.completeness,
    canEdit:auth.canEdit && !pair, room:roomId, rooms:[...el('room').options].map(o => ({id:o.value,name:o.text})),
    ...pair,
  });
}
action('compare-options', async () => {
  showBranches(await comparisonBranchList(request));
  openComparison();
});
async function readHistory(more = false) {
  const revId = revision.id,
    ticket = ++historyGeneration;
  const q = new URLSearchParams({ head: revId, limit: 20 });
  if (more && historyCursor) q.set('cursor', historyCursor);
  const data = await request('/history?' + q);
  if (revision.id !== revId || ticket !== historyGeneration) return;
  if (!more) el('history').replaceChildren();
  const rows = document.createElement('ul');
  linkList(
    rows,
    data.revisions.map((r) => [r.message || r.id, href({ revision: r.id })]),
  );
  el('history').append(...rows.childNodes);
  historyCursor = data.nextCursor;
  el('more').hidden = !historyCursor;
}
function showReviewNotes(container, report, purpose, retained = []) {
  function field(label, value, roomId) {
    const wrapper = document.createElement('label'), input = document.createElement('textarea');
    input.rows = 2;
    input.maxLength = 2048;
    input.required = true;
    input.value = retained.find(row => row.roomId === roomId)?.text ?? value;
    if (roomId !== undefined) input.dataset.scope = JSON.stringify(roomId);
    wrapper.append(label, input);
    container.append(wrapper);
  }
  field('Design intent', purpose);
  for (const id of report.roomIds) field('Room summary · ' + id, report.byRoom[id].join('. ').slice(0,2048), id);
  if (report.shared) field('Shared changes', report.globalChanges.join('. ').slice(0,2048) || purpose, null);
}
function showChangeNotes(container, before, after, purpose) {
  showReviewNotes(container, reviewDesignChanges(before, after), purpose);
}
function readChangeNotes(container) {
  const inputs = [...container.querySelectorAll('textarea')];
  if (!inputs.length) return {};
  if (!inputs.every(node => node.reportValidity())) throw new Error('Complete the design intent and summaries.');
  return {intent:inputs[0].value, summaries:inputs.slice(1).map(input => ({roomId:JSON.parse(input.dataset.scope),text:input.value}))};
}
let restoreKey = '', restoreTicket = 0;
async function refreshRestore() {
  if (!historical || !auth?.canEdit || !revision || el('version-pane').hidden) return;
  const form = el('restore'), target = branches.find(entry => entry.name === form.elements.target.value);
  if (!target) return;
  const key = JSON.stringify([revision.id, target.name, target.headRevisionId]);
  if (key === restoreKey) return;
  const ticket = ++restoreTicket, button = form.querySelector('button'), container = el('restore-notes');
  restoreKey = '';
  button.disabled = true;
  container.replaceChildren();
  const current = await request('/revisions/' + enc(target.headRevisionId));
  if (ticket !== restoreTicket) return;
  if (revision.state.source || current.state.source) showChangeNotes(container, current.state, revision.state, 'Restore ' + revision.id);
  restoreKey = key;
  button.disabled = false;
}
el('restore').elements.target.onchange = () => void refreshRestore().catch(error => notice(error.message));
function textElement(tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}
function decisionDate(value) {
  return new Date(value).toLocaleDateString(undefined, {month:'short',day:'numeric',year:'numeric'});
}
function actorName(actor) {
  return typeof actor === 'string' ? actor : actor?.displayName ?? actor?.name ?? actor?.id;
}
function decisionTitle(item) {
  return (item.outcome === 'accepted' ? 'Accepted' : 'Declined') + ' · ' + item.summary;
}
function appendDecisionNotes(entry, item) {
  if (item.supersededById) entry.append(textElement('p','Replaced by a later decision.'));
  if (item.rationale) entry.append(textElement('p',item.rationale));
  if (!item.choices?.length) return;
  const list = document.createElement('ul');
  list.className = 'decision-choices';
  for (const choice of item.choices) {
    const row = textElement('li',choice.summary);
    if (choice.supersededById) row.prepend(textElement('small','Replaced · '));
    if (choice.rationale) row.append(textElement('p',choice.rationale));
    list.append(row);
  }
  entry.append(list);
}

const related = document.createElement('section');
related.id = 'related-decisions';
related.hidden = true;
el('plan-summary').after(related);
function showRelatedDecisions(decisions) {
  related.replaceChildren();
  related.hidden = !decisions?.length;
  if (related.hidden) return;
  related.append(textElement('h3','Related decisions'));
  for (const item of decisions) {
    const entry = document.createElement('div');
    entry.append(textElement('strong',decisionTitle(item)));
    appendDecisionNotes(entry,item);
    related.append(entry);
  }
}

function showComments(container, comments) {
  container.replaceChildren(...comments.map(({actor, createdAt, message}) => {
    const item = document.createElement('div');
    item.append(textElement('small', [actorName(actor), decisionDate(createdAt)].filter(Boolean).join(' · ')),
      textElement('p',message));
    return item;
  }));
  if (!comments.length) container.append(textElement('p','No comments yet.'));
}

function attachDiscussion(entry,planId) {
  const thread = document.createElement('div');
  entry.append(thread);
  entry.addEventListener('toggle',async()=>{
    if (!entry.open) return;
    thread.textContent = 'Loading discussion…';
    try {
      const result = await request('/proposals/'+enc(planId));
      showComments(thread, result.comments);
    } catch (error) { thread.textContent = error.message; }
  });
}

let reviewTicket = 0;
async function refreshReviews() {
  const ticket = ++reviewTicket;
  const [history, proposals] = await Promise.all([request('/decisions'), request('/proposals')]);
  if (ticket !== reviewTicket) return;
  const open = proposals.proposals.filter(item=>['open','stale'].includes(item.status) && item.planId !== plan?.id);
  const decisions = history.decisions;
  el('proposal-history').hidden = !open.length && !decisions.length;
  el('open-proposals').replaceChildren(...open.map(item => {
    const entry = document.createElement('details');
    const route = item.sourceBranch+' → '+item.targetBranch;
    const title = item.title !== item.sourceBranch+' into '+item.targetBranch ? item.title : route;
    const stale = item.status === 'stale';
    entry.append(textElement('summary', (stale ? 'Outdated · ' : 'Open · ')+title));
    if (title !== route) entry.append(textElement('small',route));
    if (item.description) entry.append(textElement('p',item.description));
    if (stale) entry.append(textElement('p','A branch changed. Prepare a new proposal to review the latest design.'));
    attachDiscussion(entry,item.planId);
    if (!stale && !historical && auth.canEdit) {
      if (item.targetBranch === branch) {
        const review = textElement('button','Review proposal');
        review.onclick = async () => {
          try {
            if (dirty || pending.length) throw new Error('Save or discard pending edits first.');
            const proposal = await request('/merge-plans/'+enc(item.planId));
            if (revision.id !== proposal.targetHeadRevisionId) throw new Error('This branch has changed. Prepare a new proposal.');
            await showPlan(proposal);
            el('cancel-plan').focus();
          } catch (error) { notice(error.message); }
        };
        entry.append(review);
      } else {
        const link = textElement('a','Open '+item.targetBranch+' to review');
        link.href = href({branch:item.targetBranch,pane:'versions'});
        entry.append(link);
      }
    }
    return entry;
  }));
  el('decision-history').replaceChildren(...decisions.map(item => {
    const entry = document.createElement('details');
    entry.append(textElement('summary',decisionTitle(item)));
    entry.append(textElement('small',[item.title,actorName(item.actor),decisionDate(item.createdAt)].filter(Boolean).join(' · ')));
    appendDecisionNotes(entry,item);
    if (item.origin === 'branch') attachDiscussion(entry,item.planId);
    const revisionId = item.mergedRevisionId ?? item.sourceHeadRevisionId;
    if (revisionId) {
      const link = textElement('a',item.mergedRevisionId ? 'View accepted revision' : 'View source revision');
      link.href = href({revision:revisionId, pane:'versions'});
      entry.append(link);
    }
    return entry;
  }));
}

async function loadDiscussion(selected) {
  const thread = el('proposal-discussion');
  thread.replaceChildren(textElement('h3','Discussion'));
  try {
    const {comments,relatedDecisions} = await request('/proposals/'+enc(selected.id));
    if (plan !== selected) return;
    showRelatedDecisions(relatedDecisions);
    const list = document.createElement('div');
    showComments(list, comments);
    const form = document.createElement('form');
    const label = textElement('label','Project comment');
    const input = document.createElement('textarea');
    input.required = true;
    input.maxLength = 2048;
    label.append(input);
    const post = textElement('button','Post comment');
    form.append(label,post);
    form.onsubmit = async event => {
      event.preventDefault();
      if (!input.value.trim()) { input.focus(); return; }
      post.disabled = true;
      try {
        await write('/merge-plans/'+enc(selected.id)+'/comments',{message:input.value.trim()});
        if (plan !== selected) return;
        await loadDiscussion(selected);
        thread.querySelector('textarea')?.focus();
      } catch (error) { notice(error.message); }
      finally { post.disabled = false; }
    };
    thread.append(list,form);
  } catch (error) {
    if (plan === selected) thread.append(textElement('p',error.message));
  }
}

async function showPlan(next) {
  if (!plan || next.previousPlanId !== plan.id) el('decision-notes').replaceChildren(decisionFields());
  plan = next;
  walkthrough?.refresh();
  refreshButtons();
  el('plan').hidden = false;
  showRelatedDecisions(next.relatedDecisions);
  void loadDiscussion(next);
  void refreshReviews().catch(error => notice(error.message));
  el('plan-title').textContent = next.title;
  el('plan-description').textContent = next.description ?? '';
  el('plan-description').hidden = !next.description;
  el('plan-summary').textContent =
    'Comparing ' +
    next.sourceBranch +
    ' with ' +
    next.targetBranch +
    '. ' +
    (next.validation.valid
      ? 'Validation passed.'
      : next.conflicts.length + ' conflicts. ' + next.validation.errors.map((e) => e.message).join(' '));
  el('diff').replaceChildren(
    ...next.groups.map((group) => {
      const item = document.createElement('li'),
        details = document.createElement('details'),
        title = document.createElement('summary');
      title.textContent = group.summary + (group.roomIds.length ? ' · ' + group.roomIds.join(', ') : '');
      details.append(title);
      for (const field of group.changes) {
        const row = document.createElement('p');
        row.textContent =
          field.path + ' · ' + JSON.stringify(field.before) + ' → ' + JSON.stringify(field.after);
        details.append(row);
      }
      item.append(details);
      return item;
    }),
  );
  el('conflicts').replaceChildren(
    ...next.conflicts.map((c) => {
      const label = document.createElement('label'),
        select = document.createElement('select');
      select.dataset.conflict = c.id;
      label.append(c.message ?? c.path, select);
      selectOptions(select, [
        ['Choose a resolution', ''],
        ...['source', 'target', 'base']
          .filter((key) => !c.choices || c.choices.includes(key))
          .map((key) => [key + ' · ' + JSON.stringify(c[key]), key]),
      ]);
      return label;
    }),
  );
  el('merge-notes').replaceChildren();
  if (next.validation.valid && !next.conflicts.length && (revision.state.source || next.candidate.source)) {
    showChangeNotes(el('merge-notes'), revision.state, next.candidate, 'Accept ' + next.sourceBranch + ' into ' + next.targetBranch);
  }
  el('resolve').hidden = !next.conflicts.length;
  el('publish').disabled = next.conflicts.length > 0 || !next.validation.valid;
  try {
    await showModel(next.validation.valid ? next.candidate : revision.state);
  } catch (error) {
    notice('Model preview unavailable. ' + error.message);
  }
}

action(
  'footprint',
  (f) =>
    trial([
      {
        type: 'set_room_footprint',
        id: f.elements.id.value,
        polygonMm: JSON.parse(f.elements.polygon.value),
      },
    ]),
  'submit',
);
action(
  'add-wall',
  (f) => {
    const value = (key) => f.elements[key].valueAsNumber;
    return trial([
      {
        type: 'add_wall',
        id: 'wall-' + makeId(),
        roomIds: [f.elements.room.value],
        startMm: [value('x1'), value('y1')],
        endMm: [value('x2'), value('y2')],
        heightMm: value('heightMm'),
        thicknessMm: value('thicknessMm'),
      },
    ]);
  },
  'submit',
);
action(
  'wall-edit',
  (form) =>
    trial([
      {
        type: 'resize_wall',
        id: form.elements.id.value,
        endMm: [form.elements.x.valueAsNumber, form.elements.y.valueAsNumber],
      },
    ]),
  'submit',
);
const openingForm = el('window-edit');
openingForm.elements.openingType.onchange = () => {
  const door = openingForm.elements.openingType.value === 'inline-sliding';
  openingForm.elements.faceSide.parentElement.hidden = !door;
  openingForm.querySelector('small').hidden = !door;
  openingForm.querySelector('button').textContent = door ? 'Preview closet door' : 'Preview window';
  if (door && !openingForm.elements.sillMm.value) openingForm.elements.sillMm.value = '0';
};
action(
  'window-edit',
  (form) => {
    const door = form.elements.openingType.value === 'inline-sliding';
    return trial([
      {
        type: door ? 'add_door' : 'add_window',
        id: (door ? 'door-' : 'window-') + makeId(),
        ...(door && { doorType: 'inline-sliding', faceSide: form.elements.faceSide.value }),
        wallId: form.elements.wallId.value,
        ...Object.fromEntries(
          ['offsetMm', 'widthMm', 'sillMm', 'heightMm'].map((key) => [key, form.elements[key].valueAsNumber]),
        ),
      },
    ]);
  },
  'submit',
);
action('fit', () => authoredStage.visible() ? authoredStage.fit() : stage?.fit(roomId));
action(
  'room',
  (select) => {
    roomId = select.value;
    updateForm(currentState());
    boards?.refresh();
    void showModel(currentState(), { fit: true, room: roomId });
  },
  'change',
);
el('wall-edit').elements.id.onchange = () => updateForm(currentState());
async function undoTrial() {
  if (!dirty || changingDraft || saving) throw new Error('No available edit to undo.');
  if (sourceReview?.load()?.submitting) throw new Error('Resume the submitted design review before editing again.');
  changingDraft = true;
  try {
    const receipt = await modelDraft.undo({ receiptOnly: true });
    dirty = receipt.canUndo;
  } finally {
    changingDraft = false;
    refreshButtons();
  }
  if (!dirty) {
    correcting = null;
    modelDraft = null;
    displayRevision(session.state());
  } else updateForm(currentState());
}
action('undo', undoTrial);
let sourceReview, sourceSubmission;
function sourceWorkflow() {
  sourceReview ??= sourceEditReview({
    projectId, branch, actor:auth.editorId, storage:sessionStorage,
    getHead:async () => {
      const result = await request('/branches');
      const entry = result.branches.find(row => row.name === branch);
      if (!entry) throw new Error('The branch is unavailable. Your private changes are retained.');
      return entry.headRevisionId;
    },
    call:(tool, body) => request('/tools/' + tool, {method:'POST',
      headers:{'Content-Type':'application/json','X-Turnkey-Editor':enc(auth.editorId)},body:JSON.stringify(body)}),
  });
  return sourceReview;
}
async function openSourceReview(snapshot) {
  const worker = sourceWorkflow();
  const record = snapshot ? worker.begin(snapshot) : worker.load();
  if (!record) throw new Error('There is no saved review to resume.');
  el('resume-source-save').hidden = false;
  notice('Checking the design and building the proposed changes…');
  sourceSubmission = await worker.review(record);
  const previewLink = el('review-preview-link');
  const verifiedUrl = sourceSubmission.report?.viewerUrl;
  previewLink.hidden = true;
  if (verifiedUrl) {
    const destination = new URL(verifiedUrl, location.href);
    if (['http:', 'https:'].includes(destination.protocol)) {
      destination.searchParams.set('scope', roomId ? 'room/' + roomId : 'house');
      previewLink.href = destination.href;
      previewLink.hidden = false;
    }
  }
  const notes = el('source-review-notes');
  notes.replaceChildren();
  showReviewNotes(notes, sourceSubmission.report, sourceSubmission.annotation?.intent ?? '', sourceSubmission.annotation?.summaries);
  for (const field of notes.querySelectorAll('textarea')) field.disabled = Boolean(sourceSubmission.submitting);
  el('source-review-status').textContent = record.submitting ? 'Retry the submitted save to recover its receipt.' : '';
  el('source-review').showModal();
  notice('Design review ready.');
}
action('resume-source-save', () => {
  const record = sourceWorkflow().load();
  if (dirty && record && !record.submitting) {
    const snapshot = modelDraft.snapshot({includeState:false});
    if (snapshot.baseRevisionId !== record.base || JSON.stringify(snapshot.operations) !== JSON.stringify(record.edits)) {
      throw new Error('Your edits have changed. Choose Review edits to build the current design.');
    }
  }
  return openSourceReview();
});
addDialogShortcut(el('source-review'), el('close-source-review'), 'workspace.review-close');
action('close-source-review', () => el('source-review').close());
action('submit-source-save', async button => {
  button.disabled = true;
  saving = true;
  try {
    const annotation = sourceSubmission.submitting ? sourceSubmission.annotation : readChangeNotes(el('source-review-notes'));
    await sourceWorkflow().publish(sourceSubmission, annotation);
    el('source-review').close();
    el('resume-source-save').hidden = true;
    dirty = false;
    correcting = null;
    modelDraft = null;
    saving = false;
    await session.refresh({force:true});
    displayRevision(session.state());
    notice('Verified design saved to ' + branch + '.');
  } catch (error) {
    el('source-review-status').textContent = error.message;
    if (error.status === 409) el('source-review-status').textContent += ' Return to the model and resume review to reconcile.';
  } finally { button.disabled = false; saving = false; refreshButtons(); }
});
action('save', async () => {
  if (!dirty || saving) return;
  saving = true;
  refreshButtons();
  try {
    const snapshot = modelDraft.snapshot({ includeState: false });
    if (modelDraft.readOnlyState().source) {
      await openSourceReview(snapshot);
      return;
    }
    const acknowledgement = correcting
      ? session.replace(correcting, snapshot.operations, { baseRevisionId: snapshot.baseRevisionId })
      : session.submit(snapshot.operations, 'Save model edits', { baseRevisionId: snapshot.baseRevisionId });
    correcting = null;
    dirty = false;
    modelDraft = null;
    // submit() persisted the request synchronously. A lost network response
    // leaves one retryable submission and the UI can accept another offline edit.
    saving = false;
    displayRevision(session.state());
    notice('Edits submitted.');
    await acknowledgement;
    notice('Edits saved to ' + branch + '.');
  } finally {
    saving = false;
    refreshButtons();
  }
});
action('retry', async () => {
  await session.refresh({ force: true });
  notice(pending.length ? 'Review the pending edits.' : 'Branch is up to date.');
});
action(
  'branches',
  (select) => {
    location.assign(href({ branch: select.value }));
  },
  'change',
);
action(
  'branch',
  async (form) => {
    const result = await write('/branches', { name: form.elements.name.value, fromRevisionId: revision.id });
    location.assign(href({ branch: result.branch }));
  },
  'submit',
);
action(
  'checkpoint',
  async (form) => {
    const cp = await write('/checkpoints', { revisionId: revision.id, name: form.elements.name.value });
    await refreshLists();
    form.reset();
    notice('Saved ' + cp.name + '.');
  },
  'submit',
);
action('more', () => readHistory(true));
action(
  'restore',
  async (form) => {
    const name = form.elements.target.value,
      target = branches.find((b) => b.name === name);
    if (restoreKey !== JSON.stringify([revision.id, name, target.headRevisionId])) {
      await refreshRestore();
      throw new Error('Review the selected target before restoring.');
    }
    await write('/reverts', {
      ...readChangeNotes(el('restore-notes')),
      branch: name,
      revisionId: revision.id,
      expectedHeadRevisionId: target.headRevisionId,
    });
    location.assign(href({ branch: name }));
  },
  'submit',
);
action(
  'merge',
  async (form) => {
    const source = branches.find((b) => b.name === form.elements.source.value);
    if (!source) throw new Error('Select an alternative to merge.');
    const title = form.elements.title.value.trim();
    const description = form.elements.description.value.trim();
    await showPlan(
      await write('/merge-plans', {
        ...(title && {title}), ...(description && {description}),
        targetBranch: branch,
        sourceBranch: source.name,
        expectedSourceHeadRevisionId: source.headRevisionId,
        expectedTargetHeadRevisionId: revision.id,
      }),
    );
    form.reset();
    el('cancel-plan').focus();
  },
  'submit',
);
action('resolve', async () => {
  const resolutions = {};
  for (const select of el('conflicts').querySelectorAll('select')) {
    if (!select.value) throw new Error('Choose a resolution for each conflict.');
    resolutions[select.dataset.conflict] = { choice: select.value };
  }
  await showPlan(await write('/merge-plans/' + enc(plan.id) + '/resolutions', { resolutions }));
});
async function closePlan() {
  plan = null;
  modelDraft = null;
  el('plan').hidden = true;
  displayRevision(session.state());
  await refreshReviews();
  el('merge').elements.source.focus();
}
action('cancel-plan', closePlan);
action('publish', async () => {
  const notes = readDecision(el('decision-notes'));
  if (!notes) return;
  await write('/merge-plans/' + enc(plan.id) + '/commit', {...notes,...readChangeNotes(el('merge-notes'))});
  location.assign(href({ branch, pane:'versions' }));
});
action('decline', async () => {
  const notes = readDecision(el('decision-notes'));
  if (!notes || !confirm('Decline this proposal? Both branches will stay unchanged.')) return;
  await write('/merge-plans/' + enc(plan.id) + '/decline', notes);
  await closePlan();
  notice('Proposal declined. Both branches are unchanged.');
});
action(
  'setup-form',
  async (form) => {
    const rooms = JSON.parse(form.elements.rooms.value),
      file = form.elements.plan.files[0];
    if (!Array.isArray(rooms) || !rooms.length) throw new Error('Supply at least one mapped room.');
    const asset = await request('/assets', {
      method: 'POST',
      headers: { 'Content-Type': file.type, 'X-Turnkey-Editor': enc(auth.editorId) },
      body: file,
    });
    const state = {
      model: {
        schemaVersion: 1,
        levels: [{ id: 'reference', name: 'Floor plan', elevationMm: 0 }],
        rooms: rooms.map(({ id, name }) => ({ id, name, levelId: 'reference', polygonMm: null })),
        walls: [],
        openings: [],
      },
      records: {},
      viewer: { schemaVersion: 1, renderer: 'turnkey', version: packageInfo.version },
      design: { schemaVersion: 1, geometryRevision: 'initial-model', instances: [] },
    };
    await write('/setup', { branch: 'main', state, floorPlan: { id: 'plan', assetId: asset.id, rooms } });
    location.assign(href({ branch: 'main' }));
  },
  'submit',
);
function registerSiteTools() {
  const api = document.modelContext;
  if (!api?.registerTool || window !== window.top) return;
  const none = { type: 'object', properties: {}, additionalProperties: false };
  const definitions = [
    {
      name: 'inspect_design_preview',
      description:
        'Read the active model, branch, exact base revision and private edits. Physical coordinates use millimeters.',
      inputSchema: none,
      execute: () => modelDraft?.snapshot() ?? { state: revision?.state, baseRevisionId: revision?.id },
    },
    {
      name: 'capture_design_preview',
      description: 'Capture the exact displayed draft from the current camera at 640 × 480.',
      inputSchema: {
        type: 'object',
        properties: { baseRevisionId: { type: 'string' }, expectedDraftRevision: { type: 'integer' } },
        required: ['baseRevisionId', 'expectedDraftRevision'],
      },
      execute: async ({ baseRevisionId, expectedDraftRevision }) => {
        if (
          !modelDraft ||
          changingDraft ||
          baseRevisionId !== draftBase ||
          expectedDraftRevision !== modelDraft.status().revision
        )
          throw new Error('Inspect the current draft again.');
        if (!exactViewerAvailable) throw new Error('The original viewer is unavailable for this revision.');
        const current = modelDraft;
        if (authoredStage.visible()) {
          const image = await authoredStage.capture();
          if (modelDraft !== current || current.status().revision !== expectedDraftRevision || !authoredStage.visible()) {
            throw new Error('The draft changed before capture.');
          }
          return {revision:expectedDraftRevision,baseRevisionId,branch,image,complete:true,unavailableAssetIds:[],unmeasuredRoomIds:[]};
        }
        const capture = await current.capture();
        if (modelDraft !== current || capture.revision !== expectedDraftRevision)
          throw new Error('The draft changed before capture.');
        return { ...capture, ...stage.status() };
      },
    },
  ];
  if (auth.canEdit && !historical)
    definitions.push(
      {
        name: 'edit_design_preview',
        description:
          'Preview typed edits. Set includeState to false for a compact revision receipt. A separate Save edits action publishes them.',
        inputSchema: {
          type: 'object',
          properties: {
            baseRevisionId: { type: 'string' },
            expectedDraftRevision: { type: 'integer' },
            operations: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object' } },
            includeState: { type: 'boolean', default: true },
          },
          required: ['baseRevisionId', 'expectedDraftRevision', 'operations'],
        },
        execute: async ({ baseRevisionId, expectedDraftRevision, operations, includeState = true }) => {
          if (baseRevisionId !== draftBase || expectedDraftRevision !== modelDraft?.status().revision)
            throw new Error('The draft base changed. Inspect the design again.');
          await trial(operations);
          return { ...(includeState ? modelDraft.snapshot() : modelDraft.status()), ...stage.status() };
        },
      },
      {
        name: 'undo_design_preview',
        description: 'Undo the last local preview batch.',
        inputSchema: {
          type: 'object',
          properties: { baseRevisionId: { type: 'string' }, expectedDraftRevision: { type: 'integer' }, includeState: { type: 'boolean', default: true } },
          required: ['baseRevisionId', 'expectedDraftRevision'],
        },
        execute: async ({ baseRevisionId, expectedDraftRevision, includeState = true }) => {
          if (baseRevisionId !== draftBase || expectedDraftRevision !== modelDraft?.status().revision)
            throw new Error('Inspect the current draft again.');
          await undoTrial();
          return { ...(includeState ? modelDraft.snapshot() : modelDraft.status()), ...stage.status() };
        },
      },
    );
  const signal = new AbortController();
  for (const tool of definitions) api.registerTool(tool, { signal: signal.signal });
  addEventListener('pagehide', () => signal.abort(), { once: true });
}
async function start() {
  if (!projectId) throw new Error('Open the project link containing its project ID.');
  const pair = readComparisonPair(page.searchParams, exactId);
  const [identity, result] = await Promise.all([request('/session'), request('/branches')]);
  el('title').textContent = identity.projectName || projectId;
  auth = hostedReadOnly ? {...identity,canEdit:false} : identity;
  if (!hostedReadOnly && !historical) {
    el('open-renovation').hidden = false;
    el('open-renovation').onclick = async () => {
      try {
        const {openRenovation} = await import('./renovation.mjs');
        openRenovation(projectId, {editorId:identity.editorId});
      } catch (error) { notice(error.message); }
    };
  }
  if (!result.branches.length && !historical) {
    if (!auth.canEdit) throw new Error('A project editor can set up this project.');
    el('setup').hidden = false;
    el('setup').append(el('open-renovation'));
    const form = el('setup-form'),
      area = document.createElement('div');
    form.elements.rooms.parentElement.before(area);
    attachFloorPlanMapper({
      container: area,
      fileInput: form.elements.plan,
      regionsInput: form.elements.rooms,
      report: notice,
    });
    notice('Upload a floor plan. Click each corner to mark the first room.');
    return;
  }
  showBranches(result);
  if (historical) {
    const id = checkpointId ? (await request('/checkpoints/' + enc(checkpointId))).revisionId : exactId;
    const saved = await request('/revisions/' + enc(id)),
      build = saved.state.viewer?.buildId;
    // Older frozen viewers cannot display a saved pair. Use the current
    // comparison UI with the exact historical scene from each revision.
    if (!pair && !saved.state.source?.build && /^[a-f0-9]{64}$/.test(build)) {
      const path = root + '/viewers/' + build + '/design.html';
      if (page.pathname !== path)
        exactViewerAvailable = (await fetch(path, { method: 'HEAD', credentials: 'same-origin' })).ok;
      if (page.pathname !== path && exactViewerAvailable) {
        page.pathname = path;
        page.searchParams.set('turnkeyTypography', '1');
        location.replace(page.href);
        return;
      }
    }
    if (saved.id !== id) throw new Error('The selected revision is unavailable.');
    displayRevision({ revision: saved });
    if (branch === 'main') watchMain(projectId, (head) => {
      mainHead = head;
      updateLatestMain();
    });
    notice(
      !exactViewerAvailable
        ? 'The saved data is available. This preview uses the current viewer because the original build is unavailable.'
        : checkpointId
          ? 'Viewing a saved checkpoint.'
          : 'Viewing a saved revision.',
    );
    if (!saved.state.model) {
      const evidence =
        saved.state.viewer?.packageSha256 ?? saved.state.importProvenance?.frozenViewer?.index?.sha256;
      el('model-info').textContent = 'This historical revision predates the editable house model.';
      if (/^[a-f0-9]{64}$/.test(evidence)) {
        const a = document.createElement('a');
        a.href = root + '/blobs/' + evidence;
        a.textContent = 'Download retained viewer artifact';
        el('model-info').append(' ', a);
      }
    }
  } else {
    session = createBranchSession({
      projectId,
      branch,
      editorId: auth.editorId ?? 'reader',
      storage: !hostedReadOnly && auth.editorId ? sessionStorage : undefined,
      WebSocket: hostedReadOnly ? null : globalThis.WebSocket,
      onChange: displayRevision,
      onError: (e) => notice(e.message),
    });
    await session.refresh({ force: true });
    const refresh = (opts) => session.refresh(opts).catch((e) => notice(e.message));
    const interval = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 1200);
    const resume = () => (document.hidden ? session.pause() : void refresh({ force: true }));
    document.addEventListener('visibilitychange', resume);
    addEventListener('online', resume);
    addEventListener(
      'pagehide',
      () => {
        clearInterval(interval);
        session.stop();
        stage?.dispose();
      },
      { once: true },
    );
    notice((auth.canEdit ? 'Editing ' : 'Viewing ') + branch + '.');
  }
  if (!historical && auth.canEdit && revision?.state.model)
    controls = mountModelControls({
      container: el('model-controls'),
      pickSurface:()=> (authoredStage.visible()?authoredStage:stage).pickSurface(),
      cancelPick:()=>{authoredStage.cancelPick();stage?.cancelPick();},
      getState: currentState,
      getRoomId: () => roomId,
      apply: trial,
      onError: (e) => notice(e.message ?? String(e)),
      onStatus: notice,
    });
  boards = mountProjectBoards({
    container: el('room-boards'),
    projectId,
    editorId: auth.editorId,
    getRevision: () => revision,
    getBranch: () => (historical ? null : branch),
    getRoomId: () => roomId || 'inbox',
    canEdit: () => auth.canEdit && !historical && !plan,
    onChange: () => session?.refresh({ force: true }),
    onRoom: (id) => {
      roomId = id === 'inbox' ? '' : id;
      updateForm(currentState());
      void showModel(currentState(), { fit: true, room: roomId });
    },
  });
  if (session) await renderTail.catch(() => {});
  const iceServers = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
    ? []
    : [{ urls: 'stun:stun.cloudflare.com:3478' }];
  const nameKey = 'turnkey:display-name:' + JSON.stringify([projectId, auth.editorId]);
  const name = el('presence-name');
  const getName = () => name.value.trim() || 'Editor';
  if (session && !hostedReadOnly) {
    name.value = sessionStorage.getItem(nameKey) || auth.displayName || '';
    name.onchange = () => {
      sessionStorage.setItem(nameKey, name.value.trim());
      presence?.refresh();
      walkthrough?.refresh();
    };
  }
  if (session && stage && !hostedReadOnly) {
    el('walkthrough').hidden = false;
    walkthrough = attachWalkthroughPresence({
      element: el('stage'),
      controlsElement: el('walkthrough-controls'),
      peerHost: document.querySelector('body > header'),
      stage,
      getSession: () => session,
      getScope: () => (plan || authoredStage.visible() ? null : { roomId: roomId ? 'room/' + roomId : 'house' }),
      getName,
      iceServers,
    });
  }
  if (session && !hostedReadOnly)
    presence = attachBoardPresence({
      element: boards.panel,
      getScope: () =>
        el('reference-pane').hidden ? null : { roomId: boards.panel.dataset.roomBoard || roomId || 'inbox' },
      getSession: () => session,
      getName,
      iceServers,
    });
  addEventListener(
    'pagehide',
    () => {
      comparison.dispose();
      authoredStage.dispose();
      boards.dispose();
      presence?.dispose();
      controls?.dispose();
      walkthrough?.dispose();
    },
    { once: true },
  );
  if (!historical && auth.canEdit && sourceWorkflow().load()) el('resume-source-save').hidden = false;
  if (page.searchParams.get('pane') === 'versions') document.querySelector('[data-pane="version-pane"]').click();
  if (pair) openComparison(pair);
  registerSiteTools();
}
addEventListener('beforeunload', (event) => {
  if (dirty) {
    event.preventDefault();
    event.returnValue = '';
  }
});
void start().catch((e) => notice(e.message));

function renderRecords(state) {
  const container = el('record-list');
  container.replaceChildren();
  const records = roomId
    ? state.model?.rooms.some((r) => r.id === roomId)
      ? getModelRoomContext(state, roomId).records
      : {}
    : (state.records ?? {});
  for (const [key, title] of [
    ['measurements', 'Measurements'],
    ['decisions', 'Owner decisions'],
    ['evidence', 'Source files'],
    ['permits', 'Permits'],
    ['validations', 'Validation'],
  ]) {
    const rows = records[key] ?? [];
    if (!rows.length) continue;
    const section = document.createElement('details'),
      heading = document.createElement('summary');
    heading.textContent = title + ' (' + rows.length + ')';
    section.append(heading);
    section.addEventListener('toggle', () => {
      if (!section.open || section.querySelector('ul')) return;
      const list = document.createElement('ul');
      for (const row of rows) {
        const item = document.createElement('li');
        item.textContent = [
          row.title ?? row.name ?? row.path ?? row.question ?? row.id,
          row.choice ?? row.value ?? row.status,
          row.unit ?? row.units,
          row.classification,
        ]
          .filter((x) => x !== undefined && x !== null)
          .join(' · ');
        if (/^[a-f0-9]{64}$/.test(row.sha256)) {
          const a = document.createElement('a');
          a.href = root + '/blobs/' + row.sha256;
          a.textContent = 'Open file';
          a.target = '_blank';
          a.rel = 'noopener';
          item.append(' ', a);
        }
        const raw = document.createElement('details'),
          label = document.createElement('summary'),
          body = document.createElement('pre');
        label.textContent = 'Record details';
        body.textContent = JSON.stringify(row, null, 2);
        raw.append(label, body);
        item.append(raw);
        list.append(item);
      }
      section.append(list);
    });
    container.append(section);
  }
  if (!container.childElementCount) container.textContent = 'No records for this view.';
}
for (const tab of document.querySelectorAll('[data-pane]')) {
  tab.onclick = () => {
    for (const other of document.querySelectorAll('[data-pane]')) {
      const active = other === tab;
      other.setAttribute('aria-pressed', String(active));
      el(other.dataset.pane).hidden = !active;
    }
    if (tab.dataset.pane === 'version-pane') void Promise.all([refreshLists(), readHistory(), refreshTree(), refreshReviews()]).catch(e => notice(e.message));
    presence?.refresh();
  };
}

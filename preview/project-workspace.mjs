import packageInfo from '../package.json' with { type: 'json' };
import { createHouseModelDraft } from '../lib/house-model.mjs';
import { applyModelOperations, getModelRoomContext } from '../shared/project-model.mjs';
import { mountModelControls } from './model-controls.mjs';
import { mountProjectBoards, attachFloorPlanMapper } from './project-room-boards.mjs';
import { attachWalkthroughPresence } from './walkthrough-presence.mjs';
import { attachBoardPresence } from './board-presence.mjs';
import { createBranchSession } from './branch-session.mjs';

const el = (id) => document.getElementById(id);
const page = new URL(location.href);
const projectId = page.searchParams.get('projectId');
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
  roomId = page.searchParams.get('room') || '';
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
  if (selector.branch) url.pathname = '/design.html';
  for (const key of ['revision', 'branch', 'checkpoint']) url.searchParams.delete(key);
  for (const [key, value] of Object.entries(selector)) if (value) url.searchParams.set(key, value);
  return url.href;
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
function showModel(state, { fit = false, room } = {}) {
  pendingDisplays++;
  renderTail = renderTail
    .catch(() => {})
    .then(async () => {
      if (!stage && state?.model) {
        const { createProjectStage } = await stageModule;
        stage = createProjectStage(el('stage'), { assetBase: root + '/blobs/' });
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
  const rooms = state.model?.rooms ?? [];
  const allRooms = new Map(rooms.map((r) => [r.id, r.name]));
  for (const floor of state.boards?.floorPlans ?? [])
    for (const r of floor.rooms ?? []) if (!allRooms.has(r.id)) allRooms.set(r.id, r.name);
  selectOptions(el('room'), [['Whole house', ''], ...[...allRooms].map(([id, name]) => [name, id])], roomId);
  roomId = el('room').value;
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
  const parts = state.model ? [state.model.rooms.length + ' rooms', walls.length + ' walls in view'] : ['This revision uses the retained historical viewer.'];
  if (loadingDetails) parts.push('Loading model details…');
  if (missing?.unavailableAssetIds.length) parts.push(missing.unavailableAssetIds.length + ' asset(s) unavailable at this revision');
  if (missing?.unmeasuredRoomIds.length) parts.push(missing.unmeasuredRoomIds.length + ' unmeasured room(s)');
  el('model-info').textContent = parts.join(' · ');
}
const currentState = () => modelDraft?.readOnlyState() ?? revision?.state;
function refreshButtons() {
  el('editing').hidden = historical || !auth?.canEdit || !revision?.state?.model || Boolean(plan);
  el('merging').hidden = historical || !auth?.canEdit || branches.length < 2;
  for (const id of ['checkpoint', 'branch']) el(id).hidden = !auth?.canEdit;
  el('save').textContent = correcting ? 'Submit corrected edits' : 'Save edits';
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
        render: (state) => showModel(state),
        waitForFrame: () => new Promise((resolve) => requestAnimationFrame(resolve)),
        capture: () => stage?.capture(),
      })
    : null;
  updateForm(state);
  void showModel(currentState(), { fit: !oldId });
  if (oldId !== next.id && !el('version-pane').hidden) void readHistory().catch((e) => notice(e.message));
  refreshButtons();
}
async function trial(operations) {
  if (!modelDraft || saving || changingDraft || plan || historical || !auth.canEdit)
    throw new Error('Open an editable branch first.');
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
  const items = branches.map((b) => [b.name, b.name]);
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
}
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
async function showPlan(next) {
  plan = next;
  walkthrough?.refresh();
  refreshButtons();
  el('plan').hidden = false;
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
        ...['source', 'target', 'base'].map((key) => [key + ' · ' + JSON.stringify(c[key]), key]),
      ]);
      return label;
    }),
  );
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
action(
  'window-edit',
  (form) =>
    trial([
      {
        type: 'add_window',
        id: 'window-' + makeId(),
        wallId: form.elements.wallId.value,
        ...Object.fromEntries(
          ['offsetMm', 'widthMm', 'sillMm', 'heightMm'].map((key) => [key, form.elements[key].valueAsNumber]),
        ),
      },
    ]),
  'submit',
);
action('fit', () => stage?.fit(roomId));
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
action('save', async () => {
  if (!dirty || saving) return;
  saving = true;
  refreshButtons();
  try {
    const snapshot = modelDraft.snapshot({ includeState: false });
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
    await write('/reverts', {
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
    await showPlan(
      await write('/merge-plans', {
        targetBranch: branch,
        sourceBranch: source.name,
        expectedSourceHeadRevisionId: source.headRevisionId,
        expectedTargetHeadRevisionId: revision.id,
      }),
    );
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
action('cancel-plan', async () => {
  plan = null;
  modelDraft = null;
  el('plan').hidden = true;
  displayRevision(session.state());
});
action('publish', async () => {
  await write('/merge-plans/' + enc(plan.id) + '/commit', {});
  location.assign(href({ branch }));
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
  el('title').textContent = projectId;
  const [identity, result] = await Promise.all([request('/session'), request('/branches')]);
  auth = identity;
  if (!result.branches.length && !historical) {
    if (!auth.canEdit) throw new Error('A project editor can set up this project.');
    el('setup').hidden = false;
    const form = el('setup-form'),
      area = document.createElement('div');
    form.elements.rooms.parentElement.before(area);
    attachFloorPlanMapper({
      container: area,
      fileInput: form.elements.plan,
      regionsInput: form.elements.rooms,
      report: notice,
    });
    notice('Upload the floor plan and its room mapping.');
    return;
  }
  showBranches(result);
  if (historical) {
    const id = checkpointId ? (await request('/checkpoints/' + enc(checkpointId))).revisionId : exactId;
    const saved = await request('/revisions/' + enc(id)),
      build = saved.state.viewer?.buildId;
    if (/^[a-f0-9]{64}$/.test(build)) {
      const path = root + '/viewers/' + build + '/design.html';
      if (page.pathname !== path)
        exactViewerAvailable = (await fetch(path, { method: 'HEAD', credentials: 'same-origin' })).ok;
      if (page.pathname !== path && exactViewerAvailable) {
        page.pathname = path;
        location.replace(page.href);
        return;
      }
    }
    displayRevision({ revision: saved });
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
      storage: auth.editorId ? sessionStorage : undefined,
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
    notice('Editing ' + branch + '.');
  }
  if (!historical && auth.canEdit && revision?.state.model)
    controls = mountModelControls({
      container: el('model-controls'),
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
  if (session) {
    name.value = sessionStorage.getItem(nameKey) || auth.displayName || '';
    name.onchange = () => {
      sessionStorage.setItem(nameKey, name.value.trim());
      presence?.refresh();
      walkthrough?.refresh();
    };
  }
  if (session && stage) {
    el('walkthrough').hidden = false;
    walkthrough = attachWalkthroughPresence({
      element: el('stage'),
      controlsElement: el('walkthrough-controls'),
      stage,
      getSession: () => session,
      getScope: () => (plan ? null : { roomId: roomId ? 'room/' + roomId : 'house' }),
      getName,
      iceServers,
    });
  }
  if (session)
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
      boards.dispose();
      presence?.dispose();
      controls?.dispose();
      walkthrough?.dispose();
    },
    { once: true },
  );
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
    if (tab.dataset.pane === 'version-pane') void Promise.all([refreshLists(), readHistory()]).catch((e) => notice(e.message));
    presence?.refresh();
  };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalPreviewSession } from '../preview/local-preview-session.mjs';
import { registerLocalPreviewTools } from '../preview/webmcp-preview.mjs';

const design = {
  schemaVersion: 1,
  geometryRevision: 'synthetic-geometry',
  instances: [{ id: 'desk', roomId: 'studio', assetRevision: 'desk-1', xMm: 200, yMm: 300, zMm: 0, yawDeg: 0 }],
};
const request = revision => ({ expectedRevision: revision, operations: [{ type: 'move', id: 'desk', pose: { xMm: 700 } }] });
const deferred = () => {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
};

function fixture(options = {}) {
  let renders = 0;
  const session = createLocalPreviewSession({
    makeId: () => 'test',
    controller: {
      read: () => ({ contextId: 'studio', baseRevisionId: 'head-1', snapshot: design, editable: options.editable ?? true }),
      validate: candidate => candidate.instances.every(row => row.roomId === 'studio' && row.xMm >= 0 && row.xMm <= 5000),
      render: () => { renders += 1; },
      waitForFrame: () => ({ frame: renders }),
      capture: () => ({ mimeType: 'image/png', dataUrl: 'data:image/png;base64,synthetic', width: 640, height: 480 }),
      ...options.controller,
    },
  });
  return { session, renders: () => renders };
}

// Same API shape as current Chromium: asynchronous registration returns undefined,
// tools unregister through AbortSignal, and execute returns serialized JSON.
function nativeRegistry() {
  const tools = new Map([['unrelated_tool', { name: 'unrelated_tool' }]]);
  return {
    tools,
    async registerTool(tool, { signal }) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (tools.has(tool.name)) throw new Error('Duplicate tool: ' + tool.name);
      tools.set(tool.name, tool);
      signal.addEventListener('abort', () => tools.delete(tool.name), { once: true });
      return undefined;
    },
    async execute(name, input, options = {}) {
      return JSON.stringify(await tools.get(name).execute(input, options));
    },
  };
}

test('registers native document tools, validates inputs and returns revision-bound plain JSON', async () => {
  const registry = nativeRegistry();
  const f = fixture();
  const installed = await registerLocalPreviewTools({ session: f.session, document: { modelContext: registry } });
  assert.equal(installed.available, true);
  assert.deepEqual(installed.tools, ['turnkey_preview_state', 'turnkey_preview_apply', 'turnkey_preview_undo', 'turnkey_preview_reset', 'turnkey_preview_capture']);
  const state = JSON.parse(await registry.execute('turnkey_preview_state', {}));
  const applyTool = registry.tools.get('turnkey_preview_apply');
  assert.equal(applyTool.annotations.readOnlyHint, false);
  assert.equal(registry.tools.get('turnkey_preview_reset').annotations.readOnlyHint, false);
  assert.equal(registry.tools.get('turnkey_preview_state').annotations.readOnlyHint, true);
  assert.equal(applyTool.inputSchema.additionalProperties, false);
  const edited = JSON.parse(await registry.execute('turnkey_preview_apply', request(state.revision)));
  assert.equal(edited.design.instances[0].xMm, 700);
  assert.equal(edited.renderedRevision, edited.revision);
  assert.equal(edited.persisted, false);
  const captured = JSON.parse(await registry.execute('turnkey_preview_capture', { expectedRevision: edited.revision }));
  assert.equal(captured.image.width, 640);
  assert.equal(captured.revision, edited.revision);
  const undone = JSON.parse(await registry.execute('turnkey_preview_undo', { expectedRevision: edited.revision }));
  assert.deepEqual(undone.design, design);
  await installed.dispose();
  await f.session.dispose();
});

test('callback validation enforces schema even when browser directly invokes invalid arguments', async () => {
  const registry = nativeRegistry();
  const f = fixture();
  const installed = await registerLocalPreviewTools({ session: f.session, modelContext: registry });
  const state = await f.session.read();
  await assert.rejects(registry.execute('turnkey_preview_state', { script: 'anything' }), { code: 'invalid_edit' });
  await assert.rejects(registry.execute('turnkey_preview_apply', { ...request(state.revision), arbitrary: true }), { code: 'invalid_edit' });
  await assert.rejects(registry.execute('turnkey_preview_apply', { expectedRevision: state.revision, operations: [{ type: 'wall', id: 'wall' }] }), { code: 'unsupported_operation' });
  await assert.rejects(registry.execute('turnkey_preview_apply', { expectedRevision: state.revision, operations: [{ type: 'move', id: 'desk', pose: { xMm: Infinity } }] }), { code: 'invalid_edit' });
  assert.equal(f.renders(), 0);
  await installed.dispose();
});

test('disposal unregisters only owned tools and stale callbacks cannot edit the scene', async () => {
  const registry = nativeRegistry();
  const f = fixture();
  const installed = await registerLocalPreviewTools({ session: f.session, modelContext: registry });
  const callback = registry.tools.get('turnkey_preview_apply').execute;
  const state = await f.session.read();
  await installed.dispose();
  await installed.dispose();
  assert.deepEqual([...registry.tools.keys()], ['unrelated_tool']);
  await assert.rejects(callback(request(state.revision)), { code: 'preview_tools_closed' });
  assert.equal(f.renders(), 0);
  assert.equal((await f.session.read()).closed, false, 'registration does not own the host session');
});

test('registration failure removes partial registrations and preserves unrelated tools', async () => {
  const registry = nativeRegistry();
  const f = fixture();
  const original = registry.registerTool;
  registry.registerTool = async (...args) => {
    if (args[0].name.endsWith('_undo')) throw new Error('Host registration failed');
    return original(...args);
  };
  await assert.rejects(registerLocalPreviewTools({ session: f.session, modelContext: registry }), /Host registration failed/);
  assert.deepEqual([...registry.tools.keys()], ['unrelated_tool']);
});

test('an existing tool name is never removed when a registration collides', async () => {
  const registry = nativeRegistry();
  const existing = { name: 'turnkey_preview_state', ownedByAnotherSession: true };
  registry.tools.set(existing.name, existing);
  await assert.rejects(registerLocalPreviewTools({ session: fixture().session, modelContext: registry }), /Duplicate tool/);
  assert.equal(registry.tools.get(existing.name), existing);
});

test('external abort cleans registration lifecycle and unsupported browser fallback has no effects', async () => {
  const registry = nativeRegistry();
  const cancellation = new AbortController();
  const f = fixture();
  await registerLocalPreviewTools({ session: f.session, modelContext: registry, signal: cancellation.signal });
  cancellation.abort();
  assert.deepEqual([...registry.tools.keys()], ['unrelated_tool']);
  const unsupported = await registerLocalPreviewTools({ session: f.session, document: {} });
  assert.equal(unsupported.available, false);
  assert.deepEqual(unsupported.tools, []);
  await unsupported.dispose();
  assert.equal(f.renders(), 0);
});

test('tools skip iframe and insecure contexts without touching the native registry', async () => {
  for (const defaultView of [
    { self: {}, top: {}, isSecureContext: true },
    { isSecureContext: false },
  ]) {
    const registry = nativeRegistry();
    const installed = await registerLocalPreviewTools({ session: fixture().session, document: { modelContext: registry, defaultView } });
    assert.equal(installed.available, false);
    assert.deepEqual([...registry.tools.keys()], ['unrelated_tool']);
  }
  const registry = nativeRegistry();
  const top = { isSecureContext: true };
  top.self = top;
  top.top = top;
  const installed = await registerLocalPreviewTools({ session: fixture().session, document: { modelContext: registry, defaultView: top } });
  assert.equal(installed.available, true);
  await installed.dispose();
});

test('read-only and capture-less controllers publish only available capabilities', async () => {
  const registry = nativeRegistry();
  const installed = await registerLocalPreviewTools({ session: fixture({ editable: false, controller: { capture: undefined } }).session, modelContext: registry });
  assert.deepEqual(installed.tools, ['turnkey_preview_state']);
  await installed.dispose();
});

test('native invocation abort reaches the active renderer and cannot commit its local edit', async () => {
  const registry = nativeRegistry();
  const entered = deferred();
  let observedSignal;
  let first = true;
  const f = fixture({ controller: {
    waitForFrame: ({ signal }) => {
      if (first) {
        first = false;
        observedSignal = signal;
        entered.resolve();
        return new Promise(() => {});
      }
      return { frame: 2 };
    },
  } });
  const installed = await registerLocalPreviewTools({ session: f.session, modelContext: registry });
  const state = await f.session.read();
  const cancellation = new AbortController();
  const pending = registry.execute('turnkey_preview_apply', request(state.revision), { signal: cancellation.signal });
  const rejection = assert.rejects(pending, { code: 'preview_cancelled' });
  await entered.promise;
  cancellation.abort();
  await rejection;
  assert.equal(observedSignal.aborted, true);
  assert.deepEqual((await f.session.read()).design, design);
  await installed.dispose();
});

test('a pre-cancelled native invocation has no projection effects', async () => {
  const registry = nativeRegistry();
  const f = fixture();
  const installed = await registerLocalPreviewTools({ session: f.session, modelContext: registry });
  const state = await f.session.read();
  const cancellation = new AbortController();
  cancellation.abort();
  await assert.rejects(registry.execute('turnkey_preview_apply', request(state.revision), { signal: cancellation.signal }), { code: 'preview_cancelled' });
  assert.equal(f.renders(), 0);
  await installed.dispose();
});

test('registration waits for host promises and cleans a late legacy registration on abort', async () => {
  const entered = deferred();
  const barrier = deferred();
  const tools = new Map([['unrelated_tool', {}]]);
  const cancellation = new AbortController();
  const registry = {
    async registerTool(tool) {
      entered.resolve();
      await barrier.promise;
      tools.set(tool.name, tool);
    },
    unregisterTool: name => tools.delete(name),
  };
  const pending = registerLocalPreviewTools({ session: fixture().session, modelContext: registry, signal: cancellation.signal });
  const rejection = assert.rejects(pending, { code: 'preview_tools_closed' });
  await entered.promise;
  cancellation.abort();
  barrier.resolve();
  await rejection;
  assert.deepEqual([...tools.keys()], ['unrelated_tool']);
});

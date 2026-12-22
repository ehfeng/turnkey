import { normalizeDesignSnapshot } from '../shared/design.mjs';

export class PreviewError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PreviewError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details) {
  throw new PreviewError(code, message, details);
}

const clone = value => structuredClone(value);
const json = value => JSON.stringify(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && value.trim() && value.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(value);
const operationTypes = ['move', 'place', 'remove'];
const poseFields = ['xMm', 'yMm', 'zMm', 'yawDeg', 'roomId'];

function keys(value, allowed, required = []) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(value, key))) {
    fail('invalid_edit', 'Unexpected or missing preview fields.');
  }
}

// The hosted review and standalone preview accept the same strictly typed
// operations. Their owners apply them to different draft histories.
export function validatePreviewOperations(operations, supported = operationTypes) {
  if (!Array.isArray(operations) || !operations.length || operations.length > 100) {
    fail('invalid_batch', 'Supply between 1 and 100 typed edits.');
  }
  for (const edit of operations) {
    if (!object(edit) || !supported.includes(edit.type)) {
      fail('unsupported_operation', 'This viewer does not support that preview operation.', {
        type: edit?.type ?? null,
        supportedOperations: supported,
      });
    }
    if (edit.type === 'place') {
      keys(edit, ['type', 'instance'], ['type', 'instance']);
      const fields = ['id', 'roomId', 'assetRevision', 'xMm', 'yMm', 'zMm', 'yawDeg'];
      keys(edit.instance, fields, fields);
      if (![edit.instance.id, edit.instance.roomId, edit.instance.assetRevision].every(identifier) ||
          !['xMm', 'yMm', 'zMm', 'yawDeg'].every(key => Number.isFinite(edit.instance[key]))) {
        fail('invalid_edit', 'A placement requires stable IDs and finite coordinates.');
      }
      continue;
    }

    const fields = edit.type === 'move' ? ['type', 'id', 'pose'] : ['type', 'id'];
    keys(edit, fields, fields);
    if (!identifier(edit.id)) fail('invalid_edit', 'An edit requires an instance ID.');
    if (edit.type === 'remove') continue;

    keys(edit.pose, poseFields);
    if (!Object.keys(edit.pose).length) fail('invalid_edit', 'A move needs at least one pose field.');
    for (const [key, value] of Object.entries(edit.pose)) {
      if (key === 'roomId' ? !identifier(value) : !Number.isFinite(value)) {
        fail('invalid_edit', 'Pose values must be finite dimensions or a room ID.', { field: key });
      }
    }
  }
}

function applyOperations(snapshot, operations, supported) {
  validatePreviewOperations(operations, supported);
  const candidate = clone(snapshot);
  for (const edit of operations) {
    if (edit.type === 'place') {
      if (candidate.instances.some(item => item.id === edit.instance.id)) {
        fail('duplicate_instance', 'This instance ID already exists.', { id: edit.instance.id });
      }
      candidate.instances.push(clone(edit.instance));
      continue;
    }
    const index = candidate.instances.findIndex(item => item.id === edit.id);
    if (index < 0) fail('unknown_instance', 'The furniture instance is unavailable.', { id: edit.id });
    if (edit.type === 'remove') candidate.instances.splice(index, 1);
    else Object.assign(candidate.instances[index], edit.pose);
  }
  return normalizeDesignSnapshot(candidate);
}

/**
 * A host owns placement validation, model projection, and actual render timing.
 * A preview never invokes persistence, collaboration, network, or geometry edits.
 * Hosts must honor AbortSignal before applying the results of asynchronous work.
 */
export function createLocalPreviewSession({
  controller,
  makeId = () => crypto.randomUUID(),
  maxUndo = 50,
  frameTimeoutMs = 5000,
  now = () => performance.now(),
} = {}) {
  if (!controller || !['read', 'render', 'waitForFrame'].every(name => typeof controller[name] === 'function')) {
    throw new TypeError('Preview controller requires read, render and waitForFrame.');
  }
  const configuredOperations = controller.operations ?? operationTypes;
  if (!Array.isArray(configuredOperations) || new Set(configuredOperations).size !== configuredOperations.length || configuredOperations.some(type => !operationTypes.includes(type))) {
    throw new TypeError('Preview operations must be a subset of move, place, remove.');
  }
  const operations = [...configuredOperations];
  if (operations.length && typeof controller.validate !== 'function') {
    throw new TypeError('Editable previews require the host placement validator.');
  }
  if (!Number.isSafeInteger(maxUndo) || maxUndo < 1 || maxUndo > 500 || !Number.isFinite(frameTimeoutMs) || frameTimeoutMs < 1) {
    throw new TypeError('Invalid preview history or frame timeout limit.');
  }
  const sessionId = String(makeId());
  if (!identifier(sessionId)) throw new TypeError('Preview session ID must be a nonempty string.');
  const listeners = new Set();
  const lifetime = new AbortController();
  let baseline;
  let design;
  let hostSignature;
  let contextId;
  let baseRevisionId = null;
  let resources = {};
  let editable = false;
  let sequence = 0;
  let renderedRevision = null;
  let frame = null;
  let history = [];
  let closed = false;
  let invalidated = false;
  let projected = false;
  let queue = Promise.resolve();
  let closing;

  const revision = () => `${sessionId}:${sequence}`;

  function state() {
    const writable = editable && operations.length > 0 && !closed && !invalidated;
    return {
      sessionId,
      revision: revision(),
      baseRevisionId,
      contextId,
      design: clone(design ?? null),
      resources: clone(resources),
      dirty: !!design && json(design) !== json(baseline),
      canUndo: history.length > 0,
      localOnly: true,
      persisted: false,
      closed,
      invalidated,
      renderedRevision,
      frame: clone(frame),
      capabilities: {
        operations: writable ? [...operations] : [],
        undo: !!writable,
        capture: !closed && !invalidated && typeof controller.capture === 'function',
        walls: false,
        persistence: false,
      },
    };
  }

  function emit() {
    const value = state();
    for (const listener of listeners) {
      try {
        listener(clone(value));
      } catch {
        // UI observers cannot undo an acknowledged render.
      }
    }
  }

  function open() {
    if (closed) fail('preview_closed', 'This local preview session is closed.');
    if (invalidated) fail('stale_context', 'The viewer changed. Start a new preview session.');
  }

  async function readHost() {
    const value = await controller.read();
    if (!object(value) || !identifier(value.contextId)) {
      fail('invalid_controller', 'The host must identify the current viewer context.');
    }
    if (value.baseRevisionId != null && !identifier(value.baseRevisionId)) {
      fail('invalid_controller', 'The host revision must be a string or null.');
    }
    return { ...value, snapshot: normalizeDesignSnapshot(value.snapshot) };
  }

  async function initialize() {
    open();
    if (baseline) return;
    const host = await readHost();
    open();
    baseline = host.snapshot;
    design = clone(baseline);
    contextId = host.contextId;
    hostSignature = json(host.snapshot);
    baseRevisionId = host.baseRevisionId ?? null;
    resources = clone(host.resources ?? {});
    editable = host.editable === true;
    emit();
  }

  async function checkContext() {
    open();
    const host = await readHost();
    open();
    if (host.contextId !== contextId || (host.baseRevisionId ?? null) !== baseRevisionId || json(host.snapshot) !== hostSignature) {
      invalidated = true;
      emit();
      fail('stale_context', 'The viewer selection or underlying draft changed. Start a new local preview session.');
    }
    editable = host.editable === true;
    resources = clone(host.resources ?? {});
  }

  function expected(input, allowed = ['expectedRevision']) {
    keys(input, allowed, allowed);
    if (!identifier(input.expectedRevision) || input.expectedRevision !== revision()) {
      fail('stale_preview', 'Read the current preview revision before changing or capturing it.', { currentRevision: revision() });
    }
  }

  function writable() {
    if (!editable || !operations.length) fail('preview_read_only', 'This viewer context does not permit draft edits.');
  }

  function active(signal) {
    if (signal?.aborted) fail(closed ? 'preview_closed' : 'preview_cancelled', 'The local preview operation was cancelled.');
  }

  function invocationSignal(signal) {
    return signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
  }

  function schedule(fn) {
    const next = queue.catch(() => {}).then(fn);
    queue = next;
    return next;
  }

  // Bound frame/capture waits and cancel host work before allowing another task.
  // The renderer must check this signal before attaching an asynchronously built overlay.
  async function renderingTask(work, signal = lifetime.signal) {
    const abort = new AbortController();
    let timer;
    let onAbort;
    const parentAbort = () => abort.abort(signal.reason);
    signal.addEventListener('abort', parentAbort, { once: true });
    if (signal.aborted) parentAbort();
    const interrupted = new Promise((_, reject) => {
      onAbort = () => reject(new PreviewError(closed ? 'preview_closed' : 'preview_cancelled', 'The preview frame was cancelled.'));
      abort.signal.addEventListener('abort', onAbort, { once: true });
      if (abort.signal.aborted) onAbort();
      timer = setTimeout(() => {
        reject(new PreviewError('render_timeout', 'The viewer did not acknowledge the frame or image.'));
        abort.abort();
      }, frameTimeoutMs);
    });
    try {
      const task = Promise.resolve().then(() => {
        if (abort.signal.aborted) throw new PreviewError('render_aborted', 'The preview frame was cancelled.');
        return work(abort.signal);
      });
      return await Promise.race([interrupted, task]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', parentAbort);
      abort.signal.removeEventListener('abort', onAbort);
    }
  }

  async function draw(snapshot, targetRevision, signal = lifetime.signal) {
    return renderingTask(async renderSignal => {
      projected = true;
      await controller.render(clone(snapshot), { revision: targetRevision, signal: renderSignal });
      renderSignal.throwIfAborted();
      return controller.waitForFrame({ revision: targetRevision, signal: renderSignal });
    }, signal);
  }

  async function project(candidate, commit, signal) {
    const before = clone(design);
    const started = now();
    const targetRevision = `${sessionId}:${sequence + 1}`;
    try {
      active(signal);
      const acknowledgement = await draw(candidate, targetRevision, signal);
      await checkContext();
      active(signal);
      writable();
      const nextFrame = { durationMs: Math.max(0, now() - started), acknowledgement: clone(acknowledgement ?? null) };
      design = candidate;
      sequence += 1;
      renderedRevision = revision();
      frame = nextFrame;
      commit(before);
      emit();
      return state();
    } catch (error) {
      if (!closed && !invalidated) {
        try {
          await checkContext();
          await draw(before, revision());
          await checkContext();
          renderedRevision = revision();
        } catch (rollbackError) {
          if (!closed) invalidated = true;
          error.rollbackError = rollbackError.message;
        }
      }
      emit();
      throw error;
    }
  }

  async function validate(candidate, edits, signal) {
    active(signal);
    const result = await controller.validate(clone(candidate), {
      operations: clone(edits),
      baseRevisionId,
      contextId,
      signal,
    });
    active(signal);
    if (result === false || result?.valid === false) {
      fail('invalid_placement', 'The host rejected this draft.', { errors: result?.errors ?? [] });
    }
    await checkContext();
    active(signal);
    writable();
  }

  return {
    read({ signal } = {}) {
      return schedule(async () => {
        active(signal);
        await initialize();
        await checkContext();
        active(signal);
        return state();
      });
    },

    apply(input, { signal } = {}) {
      const request = clone(input);
      const callSignal = invocationSignal(signal);
      return schedule(async () => {
        active(callSignal);
        await initialize();
        await checkContext();
        active(callSignal);
        expected(request, ['expectedRevision', 'operations']);
        writable();
        const candidate = applyOperations(design, request.operations, operations);
        await validate(candidate, request.operations, callSignal);
        return project(candidate, before => {
          history.push(before);
          if (history.length > maxUndo) history.shift();
        }, callSignal);
      });
    },

    undo(input, { signal } = {}) {
      const request = clone(input);
      const callSignal = invocationSignal(signal);
      return schedule(async () => {
        active(callSignal);
        await initialize();
        await checkContext();
        active(callSignal);
        expected(request);
        writable();
        if (!history.length) fail('nothing_to_undo', 'No local batch remains to undo.');
        const candidate = clone(history.at(-1));
        await validate(candidate, [], callSignal);
        return project(candidate, () => history.pop(), callSignal);
      });
    },

    reset(input, { signal } = {}) {
      const request = clone(input);
      const callSignal = invocationSignal(signal);
      return schedule(async () => {
        active(callSignal);
        await initialize();
        await checkContext();
        active(callSignal);
        expected(request);
        writable();
        await validate(baseline, [], callSignal);
        return project(clone(baseline), () => { history = []; }, callSignal);
      });
    },

    capture(input, { signal } = {}) {
      const request = clone(input);
      const callSignal = invocationSignal(signal);
      return schedule(async () => {
        active(callSignal);
        await initialize();
        await checkContext();
        active(callSignal);
        expected(request);
        if (typeof controller.capture !== 'function') {
          fail('capture_unavailable', 'This viewer does not expose image capture.');
        }
        if (renderedRevision !== revision()) {
          const acknowledgement = await draw(design, revision(), callSignal);
          await checkContext();
          active(callSignal);
          renderedRevision = revision();
          frame = { acknowledgement: clone(acknowledgement ?? null) };
        }
        const image = await renderingTask(renderSignal => controller.capture({ revision: revision(), signal: renderSignal }), callSignal);
        await checkContext();
        active(callSignal);
        return {
          sessionId,
          revision: revision(),
          baseRevisionId,
          localOnly: true,
          persisted: false,
          renderedRevision,
          image: clone(image),
        };
      });
    },

    subscribe(listener) {
      if (typeof listener !== 'function') throw new TypeError('Preview listener must be a function.');
      listeners.add(listener);
      if (baseline) listener(state());
      return () => listeners.delete(listener);
    },

    dispose() {
      if (closing) return closing;
      closed = true;
      lifetime.abort();
      emit();
      closing = schedule(async () => {
        try {
          if (baseline && projected) {
            const host = await readHost();
            if (host.contextId === contextId && (host.baseRevisionId ?? null) === baseRevisionId && json(host.snapshot) === hostSignature) {
              await draw(baseline, `${sessionId}:restored`, new AbortController().signal);
            }
          }
        } finally {
          listeners.clear();
        }
      });
      return closing;
    },
  };
}

import { PreviewError } from './local-preview-session.mjs';

const identifier = { type: 'string', minLength: 1, maxLength: 1024 };
const poseProperties = {
  xMm: { type: 'number' },
  yMm: { type: 'number' },
  zMm: { type: 'number' },
  yawDeg: { type: 'number' },
  roomId: identifier,
};
const instanceProperties = {
  id: identifier,
  roomId: identifier,
  assetRevision: identifier,
  xMm: { type: 'number' },
  yMm: { type: 'number' },
  zMm: { type: 'number' },
  yawDeg: { type: 'number' },
};

function schema(properties, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false };
}

const operationSchemas = {
  move: schema({
    type: { const: 'move' },
    id: identifier,
    pose: { ...schema(poseProperties, []), minProperties: 1 },
  }),
  place: schema({ type: { const: 'place' }, instance: schema(instanceProperties) }),
  remove: schema({ type: { const: 'remove' }, id: identifier }),
};

function emptyInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) {
    throw new PreviewError('invalid_edit', 'The state tool accepts an empty object.');
  }
}

/**
 * Register tools only for this local preview. Importing the module has no browser
 * side effects. Current WebMCP uses document.modelContext and AbortSignal cleanup.
 * The returned disposer removes these registrations, never other page tools, and
 * does not dispose the host-owned preview session.
 */
export async function registerLocalPreviewTools({
  session,
  document = globalThis.document,
  modelContext = document?.modelContext,
  prefix = 'turnkey_preview',
  signal,
} = {}) {
  const view = document?.defaultView;
  if (view?.isSecureContext === false || (view && view.top !== view.self) || !modelContext || typeof modelContext.registerTool !== 'function') {
    return { available: false, tools: [], dispose: async () => {} };
  }
  if (!session || !['read', 'apply', 'undo'].every(name => typeof session[name] === 'function')) {
    throw new TypeError('WebMCP preview tools require a local preview session.');
  }
  if (typeof prefix !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(prefix)) {
    throw new TypeError('Invalid preview tool name prefix.');
  }
  const registration = new AbortController();
  const registered = [];
  let closed = false;
  let cleanup;

  function open() {
    if (closed || registration.signal.aborted) {
      throw new PreviewError('preview_tools_closed', 'These local preview tools are no longer registered.');
    }
  }

  function dispose() {
    if (cleanup) return cleanup;
    closed = true;
    registration.abort();
    signal?.removeEventListener('abort', externalAbort);
    cleanup = (async () => {
      // Compatibility for older hosts. Current native WebMCP removes tools when
      // the registration signal is aborted, and has no unregisterTool method.
      if (typeof modelContext.unregisterTool === 'function') {
        await Promise.all(registered.map(name => modelContext.unregisterTool(name)));
      }
    })();
    return cleanup;
  }

  function externalAbort() {
    // Native signal cleanup is synchronous; legacy cleanup failure must not
    // create an unhandled rejection from an AbortSignal event listener.
    void dispose().catch(() => {});
  }

  signal?.addEventListener('abort', externalAbort, { once: true });
  if (signal?.aborted) externalAbort();

  function tool(suffix, description, inputSchema, readOnlyHint, execute) {
    return {
      name: `${prefix}_${suffix}`,
      description,
      inputSchema,
      annotations: { readOnlyHint },
      async execute(input, { signal: invocationSignal } = {}) {
        open();
        if (invocationSignal?.aborted) {
          throw new PreviewError('preview_cancelled', 'The local preview tool call was cancelled.');
        }
        const result = await execute(input, { signal: invocationSignal });
        open();
        return result;
      },
    };
  }

  try {
    open();
    // A host with a shared UI history can register while its first render
    // is still in progress, without exposing that transitional draft.
    const capabilities = session.capabilities ?? (await session.read()).capabilities;
    open();
    const definitions = [tool(
      'state',
      'Read the local unsaved furniture preview, revision, available rooms/assets and supported operations. Coordinates are room-local millimetres; yaw is degrees. Walls and persistence are unsupported. Read this before edits.',
      schema({}),
      true,
      (input, options) => { emptyInput(input); return session.read(options); },
    )];
    const supported = capabilities.operations;
    if (supported.length) {
      definitions.push(tool(
        'apply',
        'Apply 1–100 typed furniture edits atomically to this local unsaved preview and await an actual rendered frame. Use stable instance, room and loaded asset IDs from state, with its expectedRevision. Does not save or publish.',
        schema({
          expectedRevision: identifier,
          operations: { type: 'array', minItems: 1, maxItems: 100, items: { oneOf: supported.map(type => operationSchemas[type]) } },
        }),
        false,
        (input, options) => session.apply(input, options),
      ));
      definitions.push(tool(
        'undo',
        capabilities.sharedUndo
          ? 'Undo the latest change in the shared browser draft, including a user gesture or import. Check undoSource and use the current expectedRevision. Does not save.'
          : 'Undo the latest local edit batch and await its rendered frame. Requires the current local expectedRevision. Does not save or modify project history.',
        schema({ expectedRevision: identifier }),
        false,
        (input, options) => session.undo(input, options),
      ));
      if (typeof session.reset === 'function') definitions.push(tool(
        'reset',
        'Discard all local preview edits and restore the preview starting design, awaiting its rendered frame. Requires the current local expectedRevision. Does not save.',
        schema({ expectedRevision: identifier }),
        false,
        (input, options) => session.reset(input, options),
      ));
    }
    if (capabilities.capture && typeof session.capture === 'function') {
      definitions.push(tool(
        'capture',
        'Capture the current acknowledged preview revision. Returns image data and dimensions as JSON with the local revision; native image display is host-dependent. Use the visible viewer/browser screenshot if the client cannot display image data. Requires current expectedRevision; does not save.',
        schema({ expectedRevision: identifier }),
        true,
        (input, options) => session.capture(input, options),
      ));
    }
    for (const definition of definitions) {
      open();
      await modelContext.registerTool(definition, { signal: registration.signal });
      registered.push(definition.name);
      if (closed && typeof modelContext.unregisterTool === 'function') {
        await modelContext.unregisterTool(definition.name);
      }
      open();
    }
    return { available: true, tools: [...registered], dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

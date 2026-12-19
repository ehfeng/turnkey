import { normalizeDesignSnapshot } from '../shared/design.mjs';
import { applyModelOperations } from '../shared/project-model.mjs';
import { PreviewError, validatePreviewOperations } from './local-preview-session.mjs';
import { floorAnchorZ, footprintDimensions } from './review-geometry.mjs';
import { registerLocalPreviewTools } from './webmcp-preview.mjs';

const operations = ['place', 'move', 'remove'];
const capabilities = { operations, undo:true, sharedUndo:true, reset:false, capture:false, walls:false, persistence:false };
const editTypes = operations.map(op => op + '_furniture');

// Validate the final layout as one batch. This uses the same room transforms,
// solid geometry and support checks as project edits, without mutating the scene.
export function validateReviewFurnitureEdits({ model, records, design, catalog }, edits) {
  if (!Array.isArray(edits) || edits.some(edit => !editTypes.includes(edit?.type))) {
    throw new PreviewError('unsupported_operation', 'Only furniture edits are supported.');
  }
  return applyModelOperations({ model, records, design, catalog }, edits).design;
}

function agentEdits(state, input) {
  validatePreviewOperations(input, operations);
  const ids = new Set(state.design.instances.map(item => item.id));
  return structuredClone(input).map(edit => {
    if (edit.type === 'place') {
      const {id} = edit.instance;
      if (ids.has(id)) throw new PreviewError('duplicate_instance', 'Use a new furniture ID for each placement.', { id });
      ids.add(id);
    }
    return { ...edit, type:edit.type + '_furniture' };
  });
}

const pick = (row, keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(row, k)).map(k => [k, row[k]]));

// Never expose imported documents, product URLs, evidence or session credentials.
function resources({ model, catalog }) {
  return {
    coordinates: 'Furniture anchors use room-local mm. Front is +Y at zero yaw. Rotate offsetMm by yawDeg counterclockwise and add it to the anchor for the center. Room polygons and walls use level-local mm.',
    placement: 'Use a new instance ID, asset id as assetRevision and floorZMm as zMm. Choose a room with a measured polygon. New wall mounts require picking a wall in the viewer.',
    rooms: model.rooms.map(room => pick(room, ['id','name','levelId','originMm','yawDeg','polygonMm'])),
    walls: model.walls.map(wall => pick(wall, ['id','levelId','roomIds','startMm','endMm','thicknessMm','heightMm'])),
    openings: model.openings.map(opening => pick(opening, ['id','wallId','kind','offsetMm','widthMm','sillMm','heightMm'])),
    assets: catalog.assets.map(asset => {
      const footprint = footprintDimensions(asset);
      const item = { ...pick(asset, ['id','name','label','heightMm']), ...footprint };
      const envelope = asset.placementEnvelope;
      if (envelope) item.placementEnvelope = pick(envelope, ['support','minMm','maxMm']);
      if (footprint && (envelope?.support === 'floor' || (!envelope && model.placementValidationVersion !== 1))) {
        item.floorZMm = floorAnchorZ(asset);
      }
      return item;
    }),
  };
}

// The editor owns the revision, render lifecycle and shared undo stack. A tool
// never opens another preview, publishes a change or resets the user's history.
export function registerReviewFurnitureTools({
  state, branch, revisionId, read, apply, undo, signal, document = globalThis.document,
}) {
  function current() {
    const draft = read();
    if (draft.busy) throw new PreviewError('preview_busy', 'Wait for the furniture editor to finish updating.');
    return draft;
  }

  function snapshot() {
    const { revision, roomId, selectedId, dirty, canUndo, undoSource, editable, sharing=false, changes=[] } = current();
    return structuredClone({
      revision, baseRevisionId:revisionId, branch, roomId:roomId ?? null, selectedId:selectedId ?? null,
      dirty, canUndo, undoSource:undoSource ?? null, editable, sharing, localOnly:!sharing, persisted:false,
      changes:changes.map(edit => ({type:edit.type.replace('_furniture',''), id:edit.instance?.id ?? edit.id})),
      capabilities:editable ? capabilities : { ...capabilities, operations:[], undo:false },
      resources:resources(state), design:normalizeDesignSnapshot(state.design),
    });
  }

  async function change(input, isUndo, invocation) {
    const keys = isUndo ? ['expectedRevision'] : ['expectedRevision','operations'];
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).length !== keys.length || !keys.every(k => Object.hasOwn(input, k))) {
      throw new PreviewError('invalid_edit', 'Unexpected or missing preview fields.');
    }
    const draft = current();
    if (typeof input.expectedRevision !== 'string' || input.expectedRevision !== draft.revision) {
      throw new PreviewError('stale_preview', 'The layout changed. Read the current preview before editing it.');
    }
    if (!draft.editable) throw new PreviewError('preview_read_only', 'The furniture draft cannot be edited right now.');
    const signals = [signal, invocation.signal].filter(Boolean);
    const options = { expectedRevision:draft.revision, signal:AbortSignal.any(signals) };
    // No await between checking the revision and handing the edit to the UI.
    if (isUndo) {
      if (!draft.canUndo) throw new PreviewError('nothing_to_undo', 'No local change remains to undo.');
      await undo(options);
    } else {
      const edits = agentEdits(state, input.operations);
      const design = validateReviewFurnitureEdits(state, edits);
      await apply(edits, { ...options, design });
    }
    return snapshot();
  }

  return registerLocalPreviewTools({
    document, signal,
    session:{
      capabilities, read:snapshot,
      apply:(input, invocation) => change(input, false, invocation),
      undo:(input, invocation) => change(input, true, invocation),
    },
  });
}

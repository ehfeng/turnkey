import { checkProjectExtensions } from './project-extensions.mjs';
import { DesignError, checkDesignFields, normalizeDesignSnapshot, requiredDesignString } from './design.mjs';
import { modelRelationships, validateProjectModel, validateProjectRecords } from './project-model.mjs';
export { DesignError as ProjectError };
export const PROJECT_SCHEMA_VERSION = 1;
export const projectError = (status, code, message, details = {}) => new DesignError(status, code, message, { schemaVersion: 1, documentationTopic: 'project-history', ...details });
export const required = (value, field) => requiredDesignString(value, field, 1024);

// Return the value JSON would restore, with sorted keys. Reject values JSON would
// silently discard, and keys that are unsafe to merge into ordinary objects.
export function copy(value) {
  function visit(v, depth) {
    if (depth > 64) throw projectError(400, 'invalid_state', 'JSON nesting exceeds 64 levels.');
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    // JSON has no negative zero.
    if (typeof v === 'number' && Number.isFinite(v)) return v === 0 ? 0 : v;
    // Array.from visits holes, which JSON writes as null.
    if (Array.isArray(v)) return Array.from(v, (item, i) => i in v ? visit(item, depth + 1) : null);
    if (v && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
      const out = {};
      for (const key of Object.keys(v).sort()) {
        if (['__proto__', 'prototype', 'constructor'].includes(key)) throw projectError(400, 'invalid_state', 'Unsafe JSON field: ' + key);
        out[key] = visit(v[key], depth + 1);
      }
      return out;
    }
    throw projectError(400, 'invalid_state', 'Expected finite JSON values.');
  }
  return visit(value, 0);
}
// Canonical JSON is also the idempotency representation.
export const canonical = value => JSON.stringify(copy(value));

// Ordinary JSON data that canonical() accepts, checked without copying it.
function isPlainJson(value, depth = 0) {
  if (depth > 64) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value !== 'object') return Number.isFinite(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) if (!isPlainJson(value[i], depth + 1)) return false;
    return true;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor' || !isPlainJson(value[key], depth + 1)) return false;
  }
  return true;
}
// Compare values already known to be plain JSON.
export function sameJson(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((value, i) => sameJson(value, b[i]));
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
}
// Anything unusual takes the canonical route, which reports the first problem.
export const equal = (a, b) => isPlainJson(a) && isPlainJson(b) ? sameJson(a, b) : canonical(a) === canonical(b);
// Compare the complete candidate to a trusted revision, including optional
// components and source provenance. Never infer this from the edit name.
export function recordsOnly(state,parent) {
  if (!parent?.model) return false;
  const {records,...inputs}=state, {records:prior,...base}=parent;
  return !equal(records??null,prior??null) && equal(inputs,base);
}
function normalizeComponents(value, completeness) {
  const state = copy(value);
  if (!state || Array.isArray(state) || typeof state !== 'object') throw projectError(400, 'invalid_state', 'Expected a project state object.');
  if (!state.model || state.repository != null) {
    required(state.repository?.commit, 'repository commit');
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(state.repository.commit)) throw projectError(400, 'invalid_state', 'Repository commit must be a full immutable Git object ID.');
  }
  if (state.design != null) {
    checkDesignFields(state.design);
    state.design = normalizeDesignSnapshot(state.design);
  }
  if (completeness === 'complete') {
    if (!state.design || !state.viewer || typeof state.viewer !== 'object' || Array.isArray(state.viewer) || !state.boards || typeof state.boards !== 'object' || Array.isArray(state.boards)) throw projectError(400, 'incomplete_state', 'Complete project state requires design, boards, and viewer components.');
  } else if (completeness !== 'source-only') throw projectError(400, 'invalid_state', 'Unknown completeness classification.');
  // ID collections merge by identity. Duplicates must never collapse in a merge.
  function ids(v, path) {
    if (Array.isArray(v)) {
      const seen = new Set();
      for (const row of v) {
        if (row && typeof row === 'object' && !Array.isArray(row) && 'id' in row) {
          required(row.id, path + ' record ID');
          if (seen.has(row.id)) throw projectError(400, 'duplicate_id', 'Duplicate record ID at ' + path, { id: row.id, path });
          seen.add(row.id);
        }
        ids(row, path + '[]');
      }
    } else if (v && typeof v === 'object') for (const [key, child] of Object.entries(v)) ids(child, path + '/' + key);
  }
  if (Object.hasOwn(state,'extensions')) checkProjectExtensions(state.extensions);
  const {extensions,...core}=state;
  ids(core, '');
  return state;
}

// Keep the evaluator separate from publication. It collects all relationship
// issues while malformed inputs still fail the usual structural checks.
export function evaluateProjectState(value) {
  const state = normalizeComponents(value, 'complete');
  const issues = modelRelationships(state.model, state.records, state.design, state.catalog);
  return {state, issues};
}

export function normalizeProjectState(value, { completeness = 'complete', validatedParent } = {}) {
  const state = normalizeComponents(value, completeness);
  if (recordsOnly(state,validatedParent)) validateProjectRecords(state.model,state.records);
  else if (state.model) validateProjectModel(state.model,state.records,state.design??undefined,state.catalog);
  return state;
}

export const hasProjectSource = state => Boolean(state?.source || state?.importProvenance?.sourceBindings);

import {checkExtensionDefinition} from '../shared/project-extensions.mjs';
import {copy,hasProjectSource,projectError,sameJson} from '../shared/project.mjs';

const fields = {
  set_extension:['type','namespace','schemaVersion','data'],
  remove_extension:['type','namespace','schemaVersion'],
  upgrade_extension:['type','namespace','fromVersion'],
};
const object = value => value && typeof value==='object' && !Array.isArray(value);
const matches = (entry,definition) => entry && definition && entry.schemaVersion===definition.schemaVersion &&
  entry.dependsOn.length===definition.dependsOn.length && entry.dependsOn.every(key=>definition.dependsOn.includes(key));

function reject(namespace,code,message,status=409) {
  throw projectError(status,code,message,{documentationTopic:'extensions',namespace});
}

// Give trusted, synchronous hooks their declared inputs only. A hook mutating
// one of its arguments cannot silently edit another part of the candidate.
function inputs(state,keys) {
  return Object.fromEntries(keys.filter(key=>Object.hasOwn(state,key)).map(key=>[key,state[key]]));
}
function invoke(fn,data,state,definition,upgrading=false) {
  try {
    const value=fn(copy(data),copy(inputs(state,definition.dependsOn)));
    if (typeof value?.then==='function') Promise.resolve(value).catch(()=>{});
    else if (upgrading ? object(value) : value===true) return copy(value);
  } catch {
    // Neither the validator's exception nor customer data belongs in diagnostics.
  }
  if (upgrading) reject(definition.namespace,'extension_migration_failed','Extension migration failed. The original revision is unchanged.',400);
  reject(definition.namespace,'extension_validation_failed','Check the extension data and its referenced project components.',400);
}

export function createExtensionRegistry(config={},customEdits={}) {
  if (!object(config)) throw new TypeError('Supply a map of project extensions.');
  for (const key of Object.keys(fields)) if (Object.hasOwn(customEdits,key))
    throw new TypeError('Configure '+key+' through projectExtensions.');
  const registry=new Map(), definitions=[];
  for (const [namespace,{schemaVersion,dependsOn,validate,description='',migrations={}}] of Object.entries(config)) {
    const definition=copy({namespace,schemaVersion,dependsOn,description});
    checkExtensionDefinition(namespace,definition);
    if (typeof validate!=='function' || typeof description!=='string' || !object(migrations))
      throw new TypeError('Invalid extension definition for '+namespace);
    const steps=new Map();
    for (const [key,step] of Object.entries(migrations)) {
      const version=Number(key);
      if (String(version)!==key || !Number.isSafeInteger(version) || version<1 || version>=schemaVersion || typeof step!=='function')
        throw new TypeError('Expected migrations keyed by earlier extension version.');
      steps.set(version,step);
    }
    definitions.push(definition);
    registry.set(namespace,{...definition,validate,steps});
  }

  function apply(state,edit) {
    const {namespace,type,schemaVersion,fromVersion}=edit;
    if (!state.model || hasProjectSource(state)) reject(namespace,'editable_model_required','Extension edits require a native project.');
    if (typeof namespace!=='string' || Object.keys(edit).some(key=>!fields[type].includes(key)) ||
        fields[type].some(key=>!Object.hasOwn(edit,key)))
      reject(namespace??null,'invalid_extension','Supply exactly the fields for this extension edit.',400);
    const definition=registry.get(namespace);
    if (!definition) reject(namespace,'unsupported_extension','This project has no handler for this extension.');
    const current=state.extensions?.[namespace];
    let data;
    if (type==='upgrade_extension') {
      if (!current || current.schemaVersion!==fromVersion || fromVersion>=definition.schemaVersion)
        reject(namespace,'extension_version_conflict','Upgrade from the exact stored version to a newer installed version.');
      data=current.data;
      for (let v=fromVersion;v<definition.schemaVersion;v++) {
        const step=definition.steps.get(v);
        if (!step) reject(namespace,'extension_migration_missing','Install every migration from the stored version.');
        data=invoke(step,data,state,definition,true);
      }
    } else {
      if (schemaVersion!==definition.schemaVersion || (current && !matches(current,definition)))
        reject(namespace,'extension_version_conflict','Check the installed definition and upgrade older data explicitly.');
      if (type==='remove_extension') {
        if (!current) reject(namespace,'missing_extension','There is no extension entry to remove.');
        delete state.extensions[namespace];
        if (!Object.keys(state.extensions).length) delete state.extensions;
        return [namespace];
      }
      if (!object(edit.data)) reject(namespace,'invalid_extension','Supply a data object.',400);
      data=copy(edit.data);
    }
    state.extensions??={};
    const dependsOn=matches(current,definition) ? current.dependsOn : definition.dependsOn;
    state.extensions[namespace]={schemaVersion:definition.schemaVersion,dependsOn:[...dependsOn],data};
    return [namespace];
  }
  function dependencies(state,{namespace}) {
    const entry=state.extensions?.[namespace];
    const keys=new Set([...registry.get(namespace).dependsOn,...(entry?.dependsOn??[])]);
    return [entry??null,inputs(state,[...keys])];
  }

  // Validate the final batch so core and extension changes can land atomically.
  // Only trusted imports can introduce arbitrary historical extension formats.
  function validate(state,parent,kind,source,edits) {
    const before=parent?.extensions??{}, after=state.extensions??{};
    const merge=!!source, restore=kind==='project.reverted';
    const written=new Set(edits?.filter(edit=>Object.hasOwn(fields,edit.type)).map(edit=>edit.namespace));
    for (const name of new Set([...Object.keys(before),...Object.keys(after)])) {
      const previous=before[name], next=after[name], definition=registry.get(name);
      const changed=!sameJson(previous,next);
      if (parent && changed && !merge && !restore && !written.has(name))
        reject(name,'extension_edit_required','Use an explicit typed edit to change extension data.');
      if (previous && !matches(previous,definition) && !(written.has(name) && matches(next,definition))) {
        if (changed || previous.dependsOn.some(key=>!sameJson(state[key],parent[key])))
          reject(name,'extension_dependency_conflict','Keep the unsupported extension and its dependencies unchanged or install a compatible handler.');
        if (definition?.schemaVersion===previous.schemaVersion)
          reject(name,'extension_version_conflict','The installed dependency declaration conflicts with the stored version.');
        continue;
      }
      // A reused namespace and version can hide two incompatible schemas.
      // Before overwriting or removing data, prove the installed handler can
      // also read the original entry in its original design.
      if (changed && matches(previous,definition)) invoke(definition.validate,previous.data,parent,definition);
      if (!next) continue;
      if (matches(next,definition)) {
        invoke(definition.validate,next.data,state,definition);
        continue;
      }
      // A source-only unknown entry is portable only alongside its exact inputs.
      if (!previous && merge && next.schemaVersion!==definition?.schemaVersion && sameJson(source.extensions?.[name],next) &&
          next.dependsOn.every(key=>sameJson(state[key],source[key]))) continue;
      reject(name,'unsupported_extension','Install a compatible extension definition before publishing this version.');
    }
  }
  const editTypes=registry.size ? Object.fromEntries(Object.keys(fields).map(key=>[key,{dependencies,apply}])) : {};
  return {definitions:copy(definitions),editTypes,validate};
}

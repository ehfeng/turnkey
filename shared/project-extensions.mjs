// Stable wire format shared by every build. Only the trusted project host
// installs handlers. No functions or migration programs come from a snapshot.
import {DesignError} from './design.mjs';

export const extensionNamespacePattern = '^[a-z][a-z0-9-]*(?:[.][a-z][a-z0-9-]*)+$';
export const extensionComponents = Object.freeze(['model','design','catalog','records','boards','source','repository','viewer','importProvenance']);
export const extensionLimit = 32;
export const extensionByteLimit = 256 * 1024;

// Renderers and room workers receive neither private payloads nor their
// component IDs. Leave the revision in the store intact for publication.
export function withoutProjectExtensions(value) {
  if (value==null || !Object.hasOwn(value,'extensions')) return value;
  const {extensions,...core}=value;
  return core;
}

const namespace = new RegExp(extensionNamespacePattern);
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const fail = (message, details={}) => {throw new DesignError(400,'invalid_extension',message,{schemaVersion:1,documentationTopic:'extensions',...details});};

function checkName(name) {
  if (typeof name!=='string' || name.length>128 || !namespace.test(name)) fail('Supply a lowercase namespaced extension ID.');
}
function checkVersion(value) {
  if (!Number.isSafeInteger(value) || value<1) fail('Supply a positive integer extension schema version.');
}
function checkDependencies(list) {
  if (!Array.isArray(list) || list.some(key=>!extensionComponents.includes(key)) || new Set(list).size!==list.length)
    fail('Declare unique core components this extension depends on.');
}

export function checkExtensionDefinition(name,{schemaVersion,dependsOn}) {
  checkName(name);
  checkVersion(schemaVersion);
  checkDependencies(dependsOn);
}

// The caller already passed the whole snapshot through copy(). Payloads
// are opaque JSON, even if the author happens to use arrays of objects with IDs.
export function checkProjectExtensions(extensions) {
  if (!object(extensions) || Object.keys(extensions).length>extensionLimit) fail('Expected up to 32 project extensions.');
  for (const [name,entry] of Object.entries(extensions)) {
    if (!object(entry) || !object(entry.data) || Object.keys(entry).length!==3)
      fail('Supply exactly schemaVersion, dependsOn and a data object.',{namespace:name});
    checkExtensionDefinition(name,entry);
  }
  if (new TextEncoder().encode(JSON.stringify(extensions)).byteLength>extensionByteLimit)
    fail('Keep all project extensions within 256 KiB. Store large assets separately.');
}

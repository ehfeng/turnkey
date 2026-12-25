import pkg from '../package.json' with {type:'json'};
import {sha256Hex} from '../shared/digest.mjs';

export const mcpVersion = pkg.version;

// Fingerprint the final descriptors, including OAuth and any app-only tools.
// Discovery order and object insertion order may differ between coordinators.
export async function catalogMetadata(tools, scope = 'project', producer = 'coordinator') {
  const descriptors = [...tools].sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const canonical = JSON.stringify(descriptors, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key,value[key]]))
      : value);
  const fingerprint = 'sha256:'+await sha256Hex(new TextEncoder().encode(canonical));
  return {'turnkey.place/catalog':{producer,version:mcpVersion,scope,toolCount:tools.length,fingerprint}};
}

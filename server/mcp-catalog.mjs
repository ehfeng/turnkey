import pkg from '../package.json' with {type:'json'};

export const mcpVersion = pkg.version;

// Fingerprint the final descriptors, including OAuth and any app-only tools.
// Discovery order and object insertion order may differ between coordinators.
export async function catalogMetadata(tools, scope = 'project', producer = 'coordinator') {
  const descriptors = [...tools].sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const canonical = JSON.stringify(descriptors, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key,value[key]]))
      : value);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const fingerprint = 'sha256:'+Array.from(new Uint8Array(digest), byte=>byte.toString(16).padStart(2,'0')).join('');
  return {'turnkey.place/catalog':{producer,version:mcpVersion,scope,toolCount:tools.length,fingerprint}};
}

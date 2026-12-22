// Both hosts use the same content address for a complete preview bundle.
// Never interpret an inventory path as a filesystem or bucket key before this check.
const required = ['index.html', 'viewer.css', 'viewer.js', 'scene.json'];
const hash = /^[0-9a-f]{64}$/;
export async function verifiedInventory(outputId, files) {
  const entries = Object.entries(files ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (typeof outputId === 'string' && hash.test(outputId) &&
      required.every(name => Object.hasOwn(files ?? {}, name)) &&
      entries.every(([path, digest]) => (required.includes(path) || /^blobs\/[0-9a-f]{64}$/.test(path))
        && typeof digest === 'string' && hash.test(digest))) {
    const canonical = new TextEncoder().encode(JSON.stringify(Object.fromEntries(entries)));
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', canonical));
    if (Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('') === outputId) return entries;
  }
  throw new Error('The build returned an invalid output inventory.');
}

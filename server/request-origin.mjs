// Shared by Node adapters and Fetch handlers. A site may contain untrusted
// siblings. Only an explicit Origin can identify an allowlisted client.
export function acceptsRequestOrigin(request, allowedOrigins = []) {
  const { headers, method } = request;
  const web = typeof headers.get === 'function';
  const get = name => web ? headers.get(name) : headers[name];
  const origin = get('origin');
  const site = get('sec-fetch-site');
  const referer = get('referer');
  const mode = get('sec-fetch-mode');
  try {
    const target = web ? new URL(request.url) : new URL((request.socket?.encrypted ? 'https://' : 'http://') + headers.host);
    if (referer != null && new URL(referer).origin !== (origin ?? target.origin)) return false;
    if (origin != null && origin !== target.origin) {
      return Array.isArray(allowedOrigins) && allowedOrigins.includes(origin) && new URL(origin).origin === origin;
    }
    if (site != null && site !== 'same-origin' && site !== 'none') return false;
    if (origin != null) return true;
    if ((method === 'GET' || method === 'HEAD') && get('upgrade') == null && mode !== 'websocket') return true;
    // Browser edits and upgrades need positive Origin evidence. Native clients
    // and trusted internal calls may omit it (Node fetch sends mode on its own).
    return site == null && referer == null && get('cookie') == null && get('sec-fetch-dest') == null &&
      mode !== 'navigate' && mode !== 'no-cors';
  } catch { return false; }
}

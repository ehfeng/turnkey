// The caller resolves the exact project revision and verifies project membership.
// Project sources may contain private evidence. Serve file bytes only as downloads.
const digestPattern = /^[a-f0-9]{64}$/;
const privateHeaders = {
  'Cache-Control': 'private, no-store',
  'Vary': 'Cookie, Authorization',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "sandbox; default-src 'none'",
};
const json = value => Response.json(value, {headers:privateHeaders});
const failure = status => new Response(null, {status,headers:privateHeaders});
const safePart = part => typeof part === 'string' && part.length > 0 && part !== '.' && part !== '..' &&
  part !== '.git' && !/[\\/\u0000-\u001f\u007f]/.test(part);
const validDigest = id => typeof id === 'string' && digestPattern.test(id);
async function verify(bytes, expected) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  const actual = Array.from(digest, byte => byte.toString(16).padStart(2,'0')).join('');
  if (actual !== expected) throw new Error('Stored project material differs from its inventory.');
}

export async function serveProjectMaterial(request, {bucket, projectId, revisionId, getRevision, path}) {
  if (!['GET','HEAD'].includes(request.method)) {
    return new Response(null,{status:405,headers:{...privateHeaders,Allow:'GET, HEAD'}});
  }
  const parts = path ? path.replace(/\/$/,'').split('/') : [];
  if (!parts.every(safePart)) return failure(404);
  const revision = await getRevision();
  if (revision?.id !== revisionId || revision?.projectId !== projectId) return failure(404);
  const evidence = revision.state?.records?.evidence;
  const inventory = evidence?.find(record => record.id === 'turnkey:project-materials')?.sha256;
  if (!validDigest(inventory)) return failure(404);
  const root = 'turnkey-projects/' + encodeURIComponent(projectId) + '/materials/files/';
  const query = new URL(request.url).searchParams;
  try {
    const saved = await bucket.get(root+inventory);
    if (!saved) return failure(503);
    const bytes = await saved.arrayBuffer();
    await verify(bytes,inventory);
    const index = JSON.parse(new TextDecoder().decode(bytes));
    if (index.schemaVersion !== 1 || !index.revisions || !index.objects) return failure(503);
    const sourceRevision = query.get('sourceRevision') ?? index.defaultRevision;
    const source = Object.hasOwn(index.revisions,sourceRevision) && index.revisions[sourceRevision];
    if (!source) return failure(404);
    if (query.get('history') === '1' && parts.length === 0) {
      const revisions = Object.entries(index.revisions).map(([id,{parents,date,title}]) => ({id,parents,date,title}));
      return request.method === 'HEAD' ? new Response(null,{headers:privateHeaders}) : json({branches:index.branches,tags:index.tags ?? {},revisions});
    }
    function info(id) {
      if (!validDigest(id)) throw new Error('Invalid project content digest.');
      const range = index.objects[id];
      if (!range || !validDigest(range.pack) || !Number.isSafeInteger(range.offset) || range.offset<0 ||
          !Number.isSafeInteger(range.byteLength) || range.byteLength<0) throw new Error('Invalid project content location.');
      return range;
    }
    async function read(id) {
      const {pack,offset,byteLength} = info(id);
      let bytes = new ArrayBuffer(0);
      if (byteLength) {
        const item = await bucket.get(root+pack,{range:{offset,length:byteLength}});
        if (!item) throw new Error('Missing material content.');
        bytes = await item.arrayBuffer();
      }
      if (bytes.byteLength !== byteLength) throw new Error('Incomplete material content.');
      await verify(bytes,id);
      return bytes;
    }
    let id=source.tree, kind='directory';
    for (let position=0; position<=parts.length; position++) {
      if (kind === 'file') {
        if (position !== parts.length || path.endsWith('/')) return failure(404);
        const {byteLength} = info(id);
        const name = parts.at(-1);
        // Keep the encoded filename out of the fallback header parameter.
        const encoded = encodeURIComponent(name).replace(/['()*]/g, char => '%'+char.charCodeAt(0).toString(16));
        return new Response(request.method === 'HEAD' ? null : await read(id), {headers:{
          ...privateHeaders, 'Content-Type':'application/octet-stream', 'Content-Length':String(byteLength),
          'Content-Disposition':"attachment; filename*=UTF-8''"+encoded, ETag:'"'+id+'"',
        }});
      }
      if (kind !== 'directory') throw new Error('Invalid project directory entry.');
      const entries = JSON.parse(new TextDecoder().decode(await read(id)));
      if (!Array.isArray(entries) || !entries.every(row => Array.isArray(row) && safePart(row[0]) &&
          ['file','directory'].includes(row[1]) && validDigest(row[2]))) throw new Error('Invalid project directory.');
      if (position === parts.length) {
        if (request.method === 'HEAD') return new Response(null,{headers:privateHeaders});
        return json({revisionId,sourceRevision,entries:entries.map(([name,type,sha256]) => ({
          name,type,sha256,...(type==='file'?{byteLength:info(sha256).byteLength}:{}),
        }))});
      }
      const found = entries.find(([name])=>name===parts[position]);
      if (!found) return failure(404);
      [,kind,id]=found;
    }
  } catch {
    return failure(503);
  }
}

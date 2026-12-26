// Serve an application database and private asset directory on loopback. The
// web root contains only the compiled editor, even when the backup has source files.
import { createServer } from 'node:http';
import {existsSync, createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'vite';
import { WebSocketServer } from 'ws';
import {createGitSourceRepository,localSourceHead} from './source-git-node.mjs';
import {createSourceWorkingCopies,guardSourcePublication} from './source-working-copies.mjs';
import { createProjectStore } from './project-store.mjs';
import { createProjectService, handleProjectRequest } from './project-api.mjs';
import { handleProjectMcpRequest } from './project-mcp.mjs';
import { createProjectUploadRegistry } from './project-uploads.mjs';
import { modelEditTypes } from '../shared/project-model.mjs';
import { createProjectAssetService, storeProjectImage } from './project-assets.mjs';
import { retainedBlobResponse, validatePublishedProject } from './project-coordinator-assets.mjs';
import { retainLocalViewer } from './local-project-viewer.mjs';
import { presentRetainedViewer, previewStylesheet } from './retained-viewer-presentation.mjs';
import { previewTypography } from './preview-typography-node.mjs';
import { viewerBrand } from './viewer-brand.mjs';
import { isLocalDesignEditor } from './local-editor-access.mjs';
import { createBranchSubscriptions, branchSubscriptionRoute } from './branch-subscriptions.mjs';

const appRoot = fileURLToPath(new URL('../', import.meta.url));
const digest = /^[0-9a-f]{64}$/;
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.woff2': 'font/woff2',
};
const inlineTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'model/gltf-binary',
  'application/json',
]);
const missing = () => new Response('Not found', { status: 404 });

async function localGeometryFile(path, maxBytes) {
  let file;
  try {
    file = await stat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!file.isFile() || file.size < 1 || file.size > maxBytes) return null;
  return { size: file.size, body: Readable.toWeb(createReadStream(path, {end:file.size - 1})) };
}

export async function startLocalProject({ directory, projectId, port = 4173, projectExtensions, sourceAuthoring: sourceConfig }) {
  if (!projectId || typeof projectId !== 'string' || /[/\\\x00-\x1f]/.test(projectId))
    throw new Error('Supply a valid --project-id.');
  const webRoot = await mkdtemp(join(tmpdir(), 'turnkey-web-'));
  const blobRoot = join(directory, 'blobs');
  let database, server, ws, maintenance, sourceAuthoring, sourcePreview;
  async function close() {
    clearInterval(maintenance);
    for (const peer of ws?.clients ?? []) peer.terminate();
    ws?.close();
    if (server?.listening) {
      const done = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await done;
    }
    await sourceAuthoring?.drainValidations();
    await sourcePreview?.close();
    database?.close();
    database = null;
    await rm(webRoot, { recursive: true, force: true });
  }
  try {
    await build({
      root: appRoot,
      configFile: false,
      logLevel: 'error',
      publicDir: false,
      base: './',
      plugins: [viewerBrand],
      resolve: { alias: { '/@turnkey': join(appRoot, 'preview') }, dedupe: ['three'] },
      build: { outDir: webRoot, assetsDir: 'bundle', rollupOptions: { input: join(appRoot, 'design.html') } },
    });
    await mkdir(blobRoot, { recursive: true });
    let depth = 0;
    function transaction(fn) {
      const name = 'project_tx_' + depth++;
      database.exec('SAVEPOINT ' + name);
      try {
        const result = fn();
        database.exec('RELEASE ' + name);
        return result;
      } catch (error) {
        database.exec('ROLLBACK TO ' + name);
        database.exec('RELEASE ' + name);
        throw error;
      } finally {
        depth--;
      }
    }
    database = new DatabaseSync(join(directory, 'project.sqlite'));
    database.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    const sql = {
      exec(statement, ...args) {
        return database.prepare(statement).all(...args);
      },
    };
    const store = createProjectStore({
      sql,
      transaction,
      projectId,
      editTypes: modelEditTypes,
      projectExtensions,
      validateState(state, parent, context) {
        guardSourcePublication(sourceAuthoring,state,parent,context);
        if (
          (state.viewer?.buildId && state.viewer.buildId !== parent?.viewer?.buildId &&
            !viewer.lookup(state.viewer.buildId, 'design.html')) ||
          (parent?.viewer?.buildId && !state.viewer?.buildId && context.kind !== 'project.reverted')
        ) {
          throw Object.assign(new Error('The viewer build is unavailable in this project.'), {
            status: 400,
            code: 'unverified_viewer',
          });
        }
        return validatePublishedProject(state, parent, context, {
          store,
          resolveAsset,
          info(hash) {
            const blob = blobInfo(hash);
            return blob && { mimeType: blob.mime_type, byteLength: blob.byte_length };
          },
        });
      },
      onBranchAdvance: (entry) => hub.notify(entry),
    });
    if (sql.exec('SELECT DISTINCT project FROM project_branches').some((row) => row.project !== projectId))
      throw new Error('The backup belongs to another project. Supply its project ID.');
    sql.exec(
      'CREATE TABLE IF NOT EXISTS project_retained_blobs(project TEXT NOT NULL,sha256 TEXT NOT NULL,mime_type TEXT NOT NULL,byte_length INTEGER NOT NULL,PRIMARY KEY(project,sha256))',
    );
    const viewer = await retainLocalViewer({ webRoot, blobRoot, projectId, sql, transaction });
    function blobInfo(hash) {
      return sql.exec(
        'SELECT mime_type, byte_length FROM project_retained_blobs WHERE project=? AND sha256=?',
        projectId,
        hash,
      )[0];
    }
    const uploads = createProjectUploadRegistry({
      sql,
      transaction,
      projectId,
      objects: {
        async put(key, bytes) {
          const path = join(blobRoot, key);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, bytes, { flag: 'wx' });
        },
        async get(key, asset) {
          return { body: Readable.toWeb(createReadStream(join(blobRoot, key))), mimeType: asset.mimeType };
        },
        async delete(key) {
          await rm(join(blobRoot, key), { force: true });
        },
      },
    });
    await uploads.sweep();
    maintenance = setInterval(() => {
      void uploads.sweep().catch((error) => console.error('Project upload cleanup failed', error.message));
    }, 60000);
    maintenance.unref();
    function resolveAsset(id) {
      const uploaded = uploads.resolveAsset(id);
      if (uploaded) return uploaded;
      const hash = /^image:([a-f0-9]{64})$/.exec(id)?.[1];
      if (!hash || !blobInfo(hash)) return null;
      const row = sql.exec(
        "SELECT asset.value AS metadata FROM project_components c, json_each(c.content,'$.assets') asset WHERE c.project=? AND c.kind='boards' AND json_extract(asset.value,'$.id')=? AND json_extract(asset.value,'$.sha256')=? LIMIT 1",
        projectId,
        id,
        hash,
      )[0];
      return row && JSON.parse(row.metadata);
    }
    const authorize = () => ({ actor: { id: 'local-editor' } });
    const assets = createProjectAssetService({
      projectId,
      authorize,
      backend: {
        put: uploads.put,
        async get(key) {
          const staged = await uploads.get(key);
          if (staged) return staged;
          const hash = key.slice('images/'.length),
            row = digest.test(hash) && blobInfo(hash);
          if (!row || !row.mime_type.startsWith('image/') || !inlineTypes.has(row.mime_type)) return null;
          return { body: Readable.toWeb(createReadStream(join(blobRoot, hash))), mimeType: row.mime_type };
        },
      },
    });
    const roomLink = ({ revisionId, roomId }) =>
      '/design.html?' + new URLSearchParams({ projectId, revision: revisionId, room: roomId });
    let sourceRepository;
    const repositoryPath=join(directory,'source.git');
    if (sourceConfig || (sourceConfig!==false && existsSync(join(repositoryPath,'HEAD')))) {
      let config=sourceConfig;
      if (!config?.repository) {
        const {startLocalSourcePreview}=await import('./authoring-local.mjs');
        const roomDrafts=sourceConfig?.roomDrafts===true;
        sourcePreview=await startLocalSourcePreview({directory,repositoryPath,projectId,roomDrafts,draftDetail:sourceConfig?.draftDetail});
        // The restored Git repository keeps its hosted identity. The project ID
        // also scopes local requests, but it can differ from the Artifacts ID.
        const sourceIds=sql.exec(`SELECT DISTINCT json_extract(c.content,'$.repositoryId') AS id
          FROM project_branches b JOIN project_revisions r ON r.project=b.project AND r.id=b.head
          JOIN project_components c ON c.project=b.project AND c.id=json_extract(r.document,'$.components.source')
          WHERE b.project=? AND c.kind='source'`,projectId).map(row=>row.id);
        if(sourceIds.length>1) throw Error('This backup has active heads from multiple source repositories. Configure the matching source repository explicitly.');
        const repository=createGitSourceRepository({directory:repositoryPath,id:sourceIds[0]??projectId,initialCommit:await localSourceHead(repositoryPath),
          attachment:async hash=>blobInfo(hash) ? readFile(join(blobRoot,hash)) : null});
        sql.exec('CREATE TABLE IF NOT EXISTS source_migration_bindings(project TEXT, revision TEXT, document TEXT NOT NULL, PRIMARY KEY(project,revision))');
        const migrationPath=join(directory,'migration.json');
        if(existsSync(migrationPath) && existsSync(join(directory,'source-bindings.json'))) {
          const migration=JSON.parse(await readFile(migrationPath,'utf8'));
          const binding=JSON.parse(await readFile(join(directory,'source-bindings.json'),'utf8'));
          if(migration.projectId!==projectId || migration.baselineCommit!==binding.baselineCommit || typeof migration.revisionId!=='string')
            throw new Error('The local source migration must identify the exact project revision and baseline.');
          sql.exec('INSERT OR IGNORE INTO source_migration_bindings VALUES(?,?,?)',projectId,migration.revisionId,JSON.stringify(binding));
        }
        repository.bindingForRevision=revisionId=>{
          const row=Array.from(sql.exec('SELECT document FROM source_migration_bindings WHERE project=? AND revision=?',projectId,revisionId))[0];
          return row ? JSON.parse(row.document) : null;
        };
        config={repository,build:sourcePreview.build,renderStill:sourcePreview.renderStill,
          verifyRetainedPreview:sourcePreview.verifyRetainedPreview,
          retainedSceneWithRecords:sourcePreview.retainedSceneWithRecords,
          retainedSceneFingerprint:sourcePreview.retainedSceneFingerprint,shareUnrenderedPreviews:true,roomDrafts};
      }
      sourceRepository=config.repository;
      sourceAuthoring=createSourceWorkingCopies({store,sql,transaction,...config});
    }
    const service = createProjectService({
      sourceAuthoring,
      store,
      authorize,
      geometryAssets: {
        sourceRepository,
        retained: {
          info(hash) {
            const row = blobInfo(hash);
            return row && { mimeType: row.mime_type, byteLength: row.byte_length };
          },
          async get(hash) {
            const row = digest.test(hash) && blobInfo(hash);
            return row && localGeometryFile(join(blobRoot, hash), row.byte_length);
          },
        },
        readBuildFile(outputId, path, _sha256, maxBytes) {
          if (!digest.test(outputId) || !/^(manifest\.json|scene\.json|blobs\/[a-f0-9]{64})$/.test(path)) return null;
          return localGeometryFile(join(directory, 'source-previews', outputId, path), maxBytes);
        },
      },
      boardTools: {
        resolveAsset,
        uploadProjectImage: bytes => storeProjectImage(bytes, uploads),
        roomLink,
        initialViewer: { schemaVersion: 1, renderer: 'turnkey', buildId: viewer.id },
      },
    });
    const root = '/api/projects/' + encodeURIComponent(projectId);
    const hub = createBranchSubscriptions(async (request, branch, cursor, limit, includePatch = false) => {
      await service.authenticate(request, 'read', 'get_branch_changes');
      return store.branchChanges({ branch, cursor, limit, includePatch });
    });
    function toRequest(req) {
      const method = req.method;
      return new Request(new URL(req.url, 'http://' + req.headers.host), {
        method,
        headers: req.headers,
        ...(['GET', 'HEAD'].includes(method) ? {} : { body: Readable.toWeb(req), duplex: 'half' }),
      });
    }
    async function route(request) {
      const url = new URL(request.url),
        path = url.pathname;
      if (path.startsWith(root + '/viewers/') && ['GET', 'HEAD'].includes(request.method)) {
        const match = /^([a-f0-9]{64})\/(design\.html|bundle\/[a-zA-Z0-9_.-]+)$/.exec(
          path.slice((root + '/viewers/').length),
        );
        const entry = match && viewer.lookup(match[1], match[2]);
        if (!entry) return missing();
        const bytes = await readFile(join(blobRoot, entry.sha256));
        const response = new Response(request.method === 'HEAD' ? null : bytes, {
          headers: {
            'Content-Type': entry.mime_type,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, immutable, max-age=31536000',
          },
        });
        return presentRetainedViewer(request, response, projectId);
      }
      if (path === root + '/mcp' || path === '/mcp') return handleProjectMcpRequest(request, service);
      if (sourcePreview && path.startsWith(root+'/source-previews/')) return await sourcePreview.route(request);
      const asset = await assets(request);
      if (asset) return asset;
      if (path.startsWith(root + '/blobs/') && request.method === 'GET') {
        const hash = path.slice((root + '/blobs/').length);
        if (!digest.test(hash)) return missing();
        const row = blobInfo(hash);
        const blob = row ? {
          body: Readable.toWeb(createReadStream(join(blobRoot, hash))),
          mimeType: row.mime_type,
          byteLength: row.byte_length,
        } : await uploads.get('images/' + hash);
        return blob ? retainedBlobResponse(blob) : missing();
      }
      if (path.startsWith('/api/')) return handleProjectRequest(request, service);
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
      if (path === '/')
        return Response.redirect(new URL('/design.html?' + new URLSearchParams({ projectId }), url), 302);
      if (path === previewStylesheet)
        return new Response(request.method === 'HEAD' ? null : previewTypography, {
          headers: { 'Content-Type': 'text/css', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' },
        });
      if (path !== '/design.html' && !/^\/bundle\/[a-zA-Z0-9_.-]+$/.test(path)) return missing();
      const file = join(webRoot, path.slice(1));
      let data;
      try {
        data = await readFile(file);
      } catch (error) {
        if (error.code === 'ENOENT') return missing();
        throw error;
      }
      return new Response(request.method === 'HEAD' ? null : data, {
        headers: {
          'Content-Type': mimeTypes[extname(file)] ?? 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    // Both the socket peer and HTTP Host/Origin must be local for the
    // single-user recovery server. Hosted projects supply their own membership checks.
    server = createServer(async (req, res) => {
      try {
        if (!isLocalDesignEditor(req) || req.headers['sec-fetch-site'] === 'cross-site') {
          res.writeHead(403);
          res.end();
          return;
        }
        const response = await route(toRequest(req));
        res.writeHead(response.status, Object.fromEntries(response.headers));
        if (response.body) await pipeline(Readable.fromWeb(response.body), res);
        else res.end();
      } catch (error) {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    });
    ws = new WebSocketServer({ noServer: true, maxPayload: 32768 });
    server.on('upgrade', async (req, socket, head) => {
      try {
        if (!isLocalDesignEditor(req)) return socket.destroy();
        const request = toRequest(req),
          route = branchSubscriptionRoute(request, projectId);
        if (!route) return socket.destroy();
        const attach = await hub.prepare(request, route.branch, route.cursor);
        ws.handleUpgrade(req, socket, head, attach);
      } catch {
        socket.destroy();
      }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    return { url: 'http://127.0.0.1:' + server.address().port, close };
  } catch (error) {
    await close();
    throw error;
  }
}

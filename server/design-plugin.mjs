import { acceptsRequestOrigin } from './request-origin.mjs';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createDesignStore } from './design-store.mjs';
import { isLocalDesignEditor } from './local-editor-access.mjs';
import { handleDesignRequest, isDesignRoute } from './design-api.mjs';

export function nodeDesignStorage(db) {
  return {
    sql: { exec: (query, ...args) => db.prepare(query).all(...args) },
    transaction(fn) {
      // A design request closes and commits its project revision atomically.
      // Nested store operations need the same rollback boundary as the host.
      const nested=db.isTransaction;
      db.exec(nested ? 'SAVEPOINT turnkey_operation' : 'BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec(nested ? 'RELEASE turnkey_operation' : 'COMMIT');
        return result;
      } catch (error) {
        if (nested) {
          db.exec('ROLLBACK TO turnkey_operation');
          db.exec('RELEASE turnkey_operation');
        } else db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

export function designServicePlugin({ projectRoot, projectId, seedSnapshot, validateSnapshot,
  capabilities = { writable: true, authRequired: false }, databasePath = join(projectRoot, '.turnkey', 'designs.sqlite'),
  handlesRequest = isDesignRoute, beforeRequest, configureProjectServer }) {
  function attach(server) {
    let db, opening, storage;
    async function openStore() {
      const { DatabaseSync } = await import('node:sqlite');
      if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true });
      db = new DatabaseSync(databasePath);
      try {
        storage = nodeDesignStorage(db);
        // A project may need to read its bundled manifest before the initial migration.
        const hasHistory = storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='design_branches'").length &&
          storage.sql.exec('SELECT head FROM design_branches WHERE project=? AND name=?', projectId, 'main').length;
        const initial = !hasHistory && typeof seedSnapshot === 'function' ? await seedSnapshot() : seedSnapshot;
        return createDesignStore({ ...storage, projectId, seedSnapshot: initial, validateSnapshot });
      } catch (error) {
        db.close();
        db = undefined;
        throw error;
      }
    }
    configureProjectServer?.(server);
    server.httpServer?.once('close', () => { db?.close(); });
    server.middlewares.use(async (req, res, next) => {
      if (!handlesRequest((req.url || '').split('?')[0])) return next();
      if (!acceptsRequestOrigin(req)) { res.writeHead(403); return res.end(); }
      try {
        const url = new URL(req.url, (req.socket.encrypted ? 'https://' : 'http://') + req.headers.host);
        const init = { method: req.method, headers: req.headers };
        if (req.method !== 'GET' && req.method !== 'HEAD') Object.assign(init, { body: req, duplex: 'half' });
        opening ??= openStore().catch(error => { opening = undefined; throw error; });
        const writable = capabilities.writable !== false && isLocalDesignEditor(req);
        const request = new Request(url, init);
        const store = await opening;
        const intercepted = await beforeRequest?.({ request, store, storage, writable });
        if (!intercepted && !isDesignRoute(url.pathname)) return next();
        const response = intercepted ?? await handleDesignRequest(request, {
          store, capabilities: { ...capabilities, writable }, authorizeSave: () => writable,
        });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch (error) { next(error); }
    });
  }
  return { name: 'turnkey-designs', configureServer: attach, configurePreviewServer: attach };
}

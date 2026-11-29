import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { inventoryViewer } from '../server/project-viewer-build.mjs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { roomServicePlugin } from '../server/rooms.mjs';
import { designServicePlugin } from '../server/design-plugin.mjs';
import { catalogServicePlugin, createFileCatalogStore } from '../server/catalog-local.mjs';

const appRoot = fileURLToPath(new URL('../', import.meta.url));

function projectRevision(root) {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','ignore'] }).trim(); }
  catch { return 'unversioned'; }
}

// Present the shipped HTML at the project's root. All asset and builder paths
// in the resulting site belong to this project, even in sibling-checkout mode.
function applicationEntry(root) {
  const entries = new Map(['index.html', 'design.html'].map(name => [join(root, name), join(appRoot, name)]));
  return {
    name: 'turnkey-project-entry', enforce: 'pre',
    resolveId(id) { if (entries.has(id)) return id; },
    load(id) {
      const template = entries.get(id);
      if (template) { this.addWatchFile(template); return readFileSync(template, 'utf8'); }
    },
    configureServer(server) {
      server.watcher.add([...entries.values()]);
      server.middlewares.use(async (req, res, next) => {
        const path = req.url?.split('?')[0];
        if (!['/', '/index.html', '/design.html'].includes(path)) return next();
        const template = entries.get(join(root, path === '/' ? 'index.html' : path.slice(1)));
        try {
          const html = await server.transformIndexHtml(req.url, readFileSync(template, 'utf8'));
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache');
          res.end(html);
        } catch (error) { next(error); }
      });
    },
  };
}

export async function createProjectConfig(projectRoot) {
  const root = realpathSync(resolve(projectRoot));
  const projectConfig = join(root, 'turnkey.project.mjs');
  const project = existsSync(projectConfig) ? (await import(pathToFileURL(projectConfig))).default : {};
  const projectViewer = join(root, 'project/viewer.mjs');
  const commit = projectRevision(root);
  const plugins = typeof project.plugins === 'function' ? await project.plugins() : [];
  const designPlugins = [];
  if (project.designStore) {
    const directory = join(root, '.turnkey', 'catalog');
    const options = typeof project.designStore === 'function'
      ? await project.designStore({ root, revision: commit, catalog: createFileCatalogStore(directory) })
      : project.designStore;
    designPlugins.push(designServicePlugin({ ...options, projectRoot: root }), catalogServicePlugin({ directory }));
  }
  return {
    root, configFile: false, base: './',
    resolve: {
      alias: {
        '/@turnkey': join(appRoot, 'preview'),
        'virtual:turnkey-project': existsSync(projectViewer) ? projectViewer : join(appRoot, 'preview/default-project.mjs'),
        'turnkey/frame': join(appRoot, 'lib/frame.mjs'),
        'turnkey/furniture': join(appRoot, 'lib/furniture.mjs'),
        'turnkey/renderer-resources': join(appRoot, 'lib/renderer-resources.mjs'),
      },
      dedupe: ['three'],
    },
    define: { __VIEWER_REVISION__: JSON.stringify(commit) },
    plugins: [applicationEntry(root), roomServicePlugin(project.rooms), ...designPlugins, ...plugins, {
      name: 'design-build-info',
      async writeBundle(options,bundle) {
        if (!options.dir || bundle['turnkey-viewer.json'] || !bundle['design.html']) return;
        const dir=resolve(root,options.dir);
        await writeFile(join(dir,'turnkey-viewer.json'),JSON.stringify(await inventoryViewer(dir)));
      },
      generateBundle() { this.emitFile({ type: 'asset', fileName: 'build-info.json', source: JSON.stringify({ commit }) + '\n' }); }
    }],
    optimizeDeps: { entries: [], include: ['three', 'three/addons/controls/OrbitControls.js'] },
    build: { outDir: 'dist', assetsDir: 'bundle', rollupOptions: { input: [join(root, 'index.html'), join(root, 'design.html')] }, chunkSizeWarningLimit: 2000 },
    server: { host: 'localhost', fs: { allow: [root, appRoot], deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.turnkey/**'] }, watch: { ignored: ['**/releases/**', '**/dist/**', '**/.turnkey/**'] } },
  };
}

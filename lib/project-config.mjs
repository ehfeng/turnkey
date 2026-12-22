import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { inventoryViewer } from '../server/project-viewer-build.mjs';
import { viewerBrand } from '../server/viewer-brand.mjs';
import { basename, dirname, join, resolve, sep } from 'node:path';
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

// Only a project's declared public selection and its chosen preview belong in the catalog.
function publicTargets(root) {
  const query = '?turnkey-public-target';
  const prefix = '\0turnkey-public-target:';
  return {
    name: 'turnkey-public-target', enforce: 'pre',
    async resolveId(source, importer) {
      if (!source.endsWith(query)) return;
      const file = await this.resolve(source.slice(0, -query.length), importer, { skipSelf: true });
      if (file) return prefix + file.id + '.mjs';
    },
    load(id) {
      if (!id.startsWith(prefix)) return;
      const file = id.slice(prefix.length, -4);
      this.addWatchFile(file);
      const {status, option_id, display_name, sole_design, render} = JSON.parse(readFileSync(file, 'utf8'));
      if (status !== 'accepted' || typeof option_id !== 'string') return 'export default null;';
      const selection = JSON.stringify({status, room_id:basename(dirname(file)), option_id,
        display_name:typeof display_name === 'string' ? display_name : option_id, sole_design:sole_design === true});
      if (typeof render !== 'string') return 'export default ' + selection;
      const image = resolve(root, render);
      const directory = join(dirname(file), 'preview') + sep;
      if (!image.startsWith(directory) || !/\.(png|jpe?g|webp|avif|gif|svg)$/i.test(image) ||
          !existsSync(image) || !realpathSync(image).startsWith(directory) || !statSync(image).isFile()) return 'export default ' + selection;
      return 'import renderUrl from ' + JSON.stringify(image + '?url') + ';' +
        'export default { ...' + selection + ', renderUrl };';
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
        'turnkey/doors': join(appRoot, 'lib/doors.mjs'),
        'turnkey/surface-finish': join(appRoot, 'lib/surface-finish.mjs'),
        'turnkey/furniture': join(appRoot, 'lib/furniture.mjs'),
        'turnkey/renderer-resources': join(appRoot, 'lib/renderer-resources.mjs'),
      },
      dedupe: ['three'],
    },
    define: { __VIEWER_REVISION__: JSON.stringify(commit) },
    plugins: [applicationEntry(root), viewerBrand, publicTargets(root), roomServicePlugin(project.rooms), ...designPlugins, ...plugins, {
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

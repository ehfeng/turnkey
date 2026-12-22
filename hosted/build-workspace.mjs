import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import {viewerBrand} from '../server/viewer-brand.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));

// Compile the same Versions UI used locally, with explicit read-only startup.
export async function buildWorkspace(assetsDirectory) {
  await build({
    root, configFile:false, envFile:false, publicDir:false, base:'/app/workspace/',
    plugins:[viewerBrand, {name:'hosted-read-only', transformIndexHtml() {
      return [{tag:'meta',attrs:{name:'turnkey-workspace-mode',content:'read-only'},injectTo:'head'}];
    }}],
    resolve:{alias:{'/@turnkey':resolve(root,'preview')}},
    build:{outDir:resolve(assetsDirectory,'app/workspace'), emptyOutDir:true,assetsDir:'bundle',
      rolldownOptions:{input:resolve(root,'design.html')},chunkSizeWarningLimit:1800},
  });
}

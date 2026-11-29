import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {projectViewerPlugin} from '../server/project-viewer-plugin.mjs';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../bin/turnkey.mjs', import.meta.url));
test('build a second project in isolation with only its own room', async t => {
  const project = await mkdtemp(join(tmpdir(), 'turnkey-second-project-'));
  t.after(() => rm(project, { force: true, recursive: true }));
  const model = join(project, 'rooms', 'sunroom', 'model');
  await mkdir(model, { recursive: true });
  await writeFile(join(model, 'build.mjs'), `export const levelId = ''; export function buildRoom({ THREE }) { const group = new THREE.Group(); group.name = 'fixture-sunroom'; return group; }`);
  await promisify(execFile)(process.execPath, [cli, 'validate', '--project', project]);
  await promisify(execFile)(process.execPath, [cli, 'build', '--project', project]);
  const html = await readFile(join(project, 'dist', 'index.html'), 'utf8');
  assert.match(html, /<canvas|id="scene"/);
  const manifest=JSON.parse(await readFile(join(project,'dist','turnkey-viewer.json'),'utf8'));
  assert.equal(manifest.buildId,createHash('sha256').update(JSON.stringify(manifest.files)).digest('hex'));
  assert.equal(manifest.files[0].path,'design.html');
  const output = join(project, 'dist', 'bundle');
  const js = await Promise.all((await readdir(output)).filter(file => file.endsWith('.js')).map(file => readFile(join(output, file), 'utf8')));
  assert.ok(js.some(source => source.includes('fixture-sunroom')), 'fixture model is reachable from the production catalog');
});


test('the plugin serves the mounted editor and archives relative modules using the same build inventory',async()=>{
  const files=new Map();
  await projectViewerPlugin().generateBundle.call({emitFile:file=>files.set(file.fileName,file.source)});
  const manifest=JSON.parse(files.get('turnkey-viewer.json'));
  assert.equal(createHash('sha256').update(JSON.stringify(manifest.files)).digest('hex'),manifest.buildId);
  for (const entry of manifest.files) {
    assert.equal(createHash('sha256').update(files.get(manifest.sourcePrefix+entry.path)).digest('hex'),entry.sha256);
  }
  assert.match(files.get('design.html'),/"\.\/project-editor\/bundle\/.+?\.js"/);
  assert.match(files.get('project-editor/design.html'),/"\.\/bundle\/.+?\.js"/);
});

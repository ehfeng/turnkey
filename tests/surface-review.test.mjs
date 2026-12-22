import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Group, Mesh, MeshStandardMaterial, PlaneGeometry } from 'three';
import { validateProject } from 'turnkey/validate';
import { compileSourceScene, digest } from '../server/authoring-scene.mjs';
import { sourcePreviewOutput } from '../server/authoring-output.mjs';
import { reviewSurfaces } from '../server/surface-review.mjs';

test('validation and the viewer assemble the same default room against the level shell', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'turnkey-surfaces-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  async function builder(path, code) {
    const model = join(dir, path, 'model');
    await mkdir(model, { recursive: true });
    await writeFile(join(model, 'build.mjs'), code);
  }
  await builder('house/levels/attic', `
    export const elevationMm = 3200;
    export function buildLevel({ THREE }) {
      const wall = new THREE.Mesh(new THREE.PlaneGeometry());
      wall.name = 'attic partition';
      wall.position.set(3, 1, -2);
      return new THREE.Group().add(wall);
    }`);
  await builder('rooms/studio', `
    export const levelId = 'attic', placement = { xMm: 3000, yMm: 2000 };
    export const options = ['', 'pine', 'birch'], DEFAULT_OPTION = 'birch';
    export function buildRoom({ THREE, option, withLevelShell }) {
      const face = new THREE.Mesh(new THREE.PlaneGeometry());
      face.name = withLevelShell ? option + ' veneer' : 'provisional shell';
      face.position.y = 1;
      return new THREE.Group().add(face);
    }`);
  const { errors, warnings } = await validateProject(dir);
  assert.deepEqual(errors, []);
  const conflicts = warnings.filter(w => w.includes('flicker'));
  assert.equal(conflicts.length, 1);
  assert.match(conflicts[0], /attic partition.*birch veneer/);
  assert.match(conflicts[0], /house.*1 m²/);

  // A declared blank option is distinct from an omitted selection.
  const { createServer } = await import('vite');
  const { createProjectConfig } = await import('turnkey/vite');
  const config = await createProjectConfig(dir);
  const server = await createServer({ ...config, optimizeDeps: { noDiscovery: true },
    server: { ...config.server, middlewareMode: true, ws: false } });
  t.after(() => server.close());
  const THREE = await import('three');
  const { loadCatalog } = await server.ssrLoadModule('/@turnkey/designs.mjs');
  const catalog = await loadCatalog();
  for (const [selection, expected] of [[{}, 'birch'], [{ option: '' }, ''], [{ option: 'pine' }, 'pine']]) {
    const house = await catalog.build('house', THREE, selection);
    assert.equal(house.getObjectByName('studio').userData.designOption, expected);
  }
});

test('full source builds check placed objects, cache by pose and accept an intentional finish', async () => {
  const panel = new Mesh(new PlaneGeometry());
  panel.name = 'partition';
  const bytes = Buffer.from(JSON.stringify(panel.toJSON())), hash = digest(bytes);
  const mesh = { id: 'panel', levelId: 'loft', assetRevision: hash, positionMm: [1000, 2000, 1500], editableParameters: [] };
  const state = {
    model: { schemaVersion: 1, levels: [{ id: 'loft', name: 'Loft', elevationMm: 3000 }],
      rooms: [{ id: 'studio', name: 'Studio', levelId: 'loft', polygonMm: [[0,0],[4000,0],[4000,4000],[0,4000]] }],
      walls: [], openings: [], meshes: [mesh] },
    design: { instances: [] },
  };
  const cache = new Map();
  async function compile(finish = false) {
    const code = `
      import { surfaceFinish } from 'turnkey/surface-finish';
      export function buildRoom({ THREE }) {
        const paint = new THREE.MeshStandardMaterial();
        const overlay = new THREE.Mesh(new THREE.PlaneGeometry(), ${finish ? 'surfaceFinish(paint)' : 'paint'});
        overlay.name = 'mural';
        overlay.position.set(1, 1.5, -2);
        return new THREE.Group().add(overlay);
      }`;
    return compileSourceScene({ state, read: p => p === 'rooms/studio/model/build.mjs' ? Buffer.from(code) : null,
      readAsset: id => id === hash ? bytes : null,
      partCache: { getAnalysis: key => cache.get(key), putAnalysis: (key, value) => cache.set(key, value) } });
  }
  const result = await compile();
  assert.equal(result.strictValidated, true);
  assert.equal(result.renderWarnings.length, 1);
  const [issue] = result.renderWarnings;
  assert.equal(issue.kind, 'coplanar_overlap');
  assert.deepEqual(new Set(issue.owners), new Set(['partition', 'mural']));
  assert.equal(issue.pointM[2], -2);
  assert.ok(issue.pointM[1] > 4 && issue.pointM[1] < 5);
  assert.deepEqual((await compile()).renderWarnings, result.renderWarnings);
  const output = await sourcePreviewOutput(result);
  const withoutWarnings = await sourcePreviewOutput({ ...result, renderWarnings: undefined });
  assert.equal(output.outputId, withoutWarnings.outputId);
  assert.deepEqual(output.renderWarnings, result.renderWarnings);
  assert.equal(output.diagnostics, undefined);
  assert.equal(JSON.parse(output.files.get('scene.json')).renderWarnings, undefined);
  mesh.positionMm[1] += 10;
  assert.equal((await compile()).renderWarnings, undefined);
  mesh.positionMm[1] -= 10;
  assert.equal((await compile(true)).renderWarnings, undefined);
});

test('a surface check without time left skips decoding and can be retried', () => {
  const preview = { model: { schemaVersion: 1, levels: [{ id: 'gallery', name: 'Gallery', elevationMm: 0 }],
    rooms: [], walls: [], openings: [], meshes: [{ id: 'screen', levelId: 'gallery',
      assetRevision: 'a'.repeat(64), editableParameters: [] }] }, design: { instances: [] } };
  let reads = 0;
  function read() {
    reads++;
    return new Mesh(new PlaneGeometry()).toJSON();
  }
  assert.equal(reviewSurfaces(preview, id => id, read, Date.now()), undefined);
  assert.equal(reads, 0);
  assert.deepEqual(reviewSurfaces(preview, id => id, read), []);
  assert.equal(reads, 1);
});

test('hosted review prioritizes a small mapped finish without loading textures or authored material metadata', () => {
  const hash = 'b'.repeat(64);
  const preview = { model: { schemaVersion: 1, levels: [{ id: 'gallery', name: 'Gallery', elevationMm: 0 }],
    rooms: [], walls: [], openings: [], meshes: [{ id: 'display', levelId: 'gallery',
      assetRevision: hash, editableParameters: [] }] }, design: { instances: [] } };
  const group = new Group();
  for (let i = 0; i < 3; i++) {
    const geometry = new PlaneGeometry(3 - i, 1);
    const base = new Mesh(geometry, new MeshStandardMaterial());
    const finish = new Mesh(geometry, new MeshStandardMaterial({roughness: i === 1 ? 0.5 : 1}));
    base.position.z = finish.position.z = i;
    base.material.userData.surfaceMapped = true;
    group.add(base, finish);
  }
  group.updateMatrixWorld(true);
  const doc = group.toJSON();
  doc.materials.at(-1).map = 'decoration';
  Object.defineProperty(doc, 'images', {get() { throw Error('Unexpected image lookup'); }});
  const issues = reviewSurfaces(preview, id => id, () => doc);
  assert.deepEqual(issues.map(w => w.areaM2), [2, 1, 3]);
});

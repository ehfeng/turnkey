import assert from 'node:assert/strict';
import test from 'node:test';
import { BoxGeometry, Mesh } from 'three';
import { compileSourceScene, digest } from '../server/authoring-scene.mjs';

const frameBounds = { minMm: [-500, -250, 0], maxMm: [500, 250, 1000] };
const frameSolids = [
  { minMm: [-500, -250, 0], maxMm: [-400, 250, 800] },
  { minMm: [400, -250, 0], maxMm: [500, 250, 800] },
  { minMm: [-500, -250, 800], maxMm: [500, 250, 1000] },
];
const roomId = 'reading-nook';
const frame = `
  function box(x, y, width, height) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, height, 0.5));
    mesh.position.set(x, y, 0);
    return mesh;
  }
  const top = new THREE.Group();
  top.position.y = 0.8;
  top.add(box(0, 0.1, 1, 0.2));
  return new THREE.Group().add(box(-0.45, 0.4, 0.1, 0.8), box(0.45, 0.4, 0.1, 0.8), top);
`;
const solid = `
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 0.5));
  mesh.position.y = 0.5;
  return mesh;
`;

function fixture(assetBody) {
  const state = {
    model: { schemaVersion: 1, levels: [{ id: 'attic', name: 'Attic', elevationMm: 0 }],
      rooms: [{ id: roomId, name: 'Reading nook', levelId: 'attic', polygonMm: [[0, 0], [4000, 0], [4000, 4000], [0, 4000]] }],
      walls: [], openings: [] },
    design: { schemaVersion: 1, geometryRevision: 'synthetic', instances: [
      { id: 'case', assetRevision: 'case-revision', roomId, xMm: 2000, yMm: 2000, zMm: 0, yawDeg: 0 },
      { id: 'block', assetRevision: 'block-revision', roomId, xMm: 2000, yMm: 2000, zMm: 0, yawDeg: 0 },
    ] },
    catalog: { assets: [
      { id: 'case-revision', placementEnvelope: { support: 'floor', ...structuredClone(frameBounds), solids: structuredClone(frameSolids) } },
      { id: 'block-revision', placementEnvelope: { support: 'floor', minMm: [-50, -50, 0], maxMm: [50, 50, 100] } },
    ] },
  };
  const files = new Map([
    ['turnkey.source.json', JSON.stringify({ assets: { 'case-revision': 'case.mjs', 'block-revision': 'block.mjs' } })],
    ['case.mjs', `export function buildAsset({ THREE }) { ${assetBody} }`],
    ['block.mjs', `export function buildAsset({ THREE }) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1));
      mesh.position.y = 0.05;
      return mesh;
    }`],
  ]);
  return { state, compile: (draftPreview = false) => compileSourceScene({
    state, read: path => files.has(path) ? Buffer.from(files.get(path)) : null, draftPreview,
  }) };
}

test('strict source builds reject declared gaps in a solid mesh and drafts explain the collision', async () => {
  const { state, compile } = fixture(solid);
  await assert.rejects(compile(), error => error.details?.kind === 'unverified_placement_solids' && error.details.assetRevision === 'case-revision');

  const { state: draft, strictValidated } = await compile(true);
  assert.equal(strictValidated,false);
  assert.deepEqual(draft.draftPlacementDiagnostics.map(issue => issue.kind), ['unverified_placement_solids', 'solid_overlap']);

  delete state.catalog.assets[0].placementEnvelope.solids;
  await assert.rejects(compile(), error => error.details?.kind === 'solid_overlap');
});

test('strict source builds verify open cuboid frames and validate their measured bounds', async () => {
  const { state, compile } = fixture(frame);
  const { state: accepted } = await compile();
  assert.deepEqual(accepted.catalog.assets[0].placementEnvelope, state.catalog.assets[0].placementEnvelope);
  assert.equal(accepted.draftPlacementDiagnostics, undefined);

  // The declared leg is 0.8 mm thinner than the mesh, within the envelope
  // measurement tolerance, but the actual collision exceeds 1 mm.
  state.catalog.assets[0].placementEnvelope.solids[0].maxMm[0] = -400.8;
  state.design.instances[1].xMm = 1648.8;
  await assert.rejects(compile(), error => error.details?.kind === 'solid_overlap' && error.details.penetrationMm > 1);
});

test('retained source builds verify the asset shown in the preview', async () => {
  const { state, compile } = fixture(frame);
  const built = await compile();
  const replacement = new Mesh(new BoxGeometry(1, 1, 0.5));
  replacement.position.y = 0.5;
  replacement.updateMatrix();
  const bytes = Buffer.from(JSON.stringify(replacement.toJSON()));
  const replacementHash = digest(bytes);
  const originalHash = built.state.catalog.assets[0].sha256;
  built.blobs.set(replacementHash, bytes);
  state.catalog = built.state.catalog;
  const sourceBindings = { version: 1, baselineCommit: 'a'.repeat(40), parts: [], presentationAssets: {} };
  state.importProvenance = { sourceBindings };
  const cache = new Map();
  const partCache = { getAnalysis:key=>cache.get(key), putAnalysis:(key,value)=>cache.set(key,value) };
  let metrics;
  const compileRetained = () => compileSourceScene({
    onProfile:profile=>{if(profile.type==='geometry') metrics=profile.summary;},
    state, read: () => null, changedPathsSince: () => [], readAsset: hash => built.blobs.get(hash), partCache,
  });

  await compileRetained();
  await compileRetained();
  assert.ok(metrics.analysisHits>0);
  assert.equal(metrics.analysisMisses,0);
  // Recheck the current envelope even when the geometry was already measured.
  const leg = state.catalog.assets[0].placementEnvelope.solids[0];
  leg.maxMm[0] -= 5;
  await assert.rejects(compileRetained(), error => error.details?.kind === 'unverified_placement_solids');
  leg.maxMm[0] += 5;
  sourceBindings.presentationAssets[originalHash] = replacementHash;
  await assert.rejects(compileRetained(), error => error.details?.kind === 'unverified_placement_solids');
});

test('animation clips or nested animation references cannot certify static gaps', async () => {
  const {state, compile} = fixture(frame);
  const built = await compile();
  state.catalog = built.state.catalog;
  const asset = state.catalog.assets[0];
  const document = JSON.parse(built.blobs.get(asset.sha256));
  state.importProvenance = {sourceBindings:{version:1,baselineCommit:'a'.repeat(40),parts:[]}};
  const compileRetained = () => compileSourceScene({
    state, read:()=>null, changedPathsSince:()=>[], readAsset:hash=>built.blobs.get(hash),
  });
  const clip = {name:'Slide leg',uuid:'motion',duration:1,tracks:[
    {name:'.position[x]',type:'number',times:[0,1],values:[-0.45,0]},
  ]};
  for (const attach of [
    doc=>{doc.animations=[clip];},
    doc=>{doc.object.children[0].animations=[clip.uuid];},
  ]) {
    const animated=structuredClone(document);
    attach(animated);
    const bytes=Buffer.from(JSON.stringify(animated));
    asset.sha256=digest(bytes);
    built.blobs.set(asset.sha256,bytes);
    await assert.rejects(compileRetained(), error=>error.details?.kind==='unverified_placement_solids');
  }
});

test('a mesh with a missing face and duplicated triangles cannot certify a solid', async () => {
  const malformed = frame.replace('mesh.position.set(x, y, 0);', `
    const { index } = mesh.geometry;
    for (let i=0; i<6; i++) index.setX(i,index.getX(i+6));
    mesh.position.set(x, y, 0);
  `);
  const { compile } = fixture(malformed);
  await assert.rejects(compile(), error => error.details?.kind === 'unverified_placement_solids');
});

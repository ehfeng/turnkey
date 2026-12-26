import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupProject, restoreProject, verifyProjectBackup } from '../server/project-backup.mjs';
import { startLocalProject } from '../server/local-project.mjs';

const plan = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);

test('installed editor serves an independent house database, immutable files and revision history', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'turnkey-application-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const app = await startLocalProject({ directory, projectId: 'atrium', port: 0 });
  t.after(() => app.close());
  const root = app.url + '/api/projects/atrium';
  async function call(path, body) {
    const response = await fetch(
      root + path,
      body
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : {},
    );
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  }
  const html = await fetch(app.url);
  assert.match(html.url, /design\.html\?projectId=atrium/);
  assert.match(await html.text(), /id="workspace"/);
  assert.equal((await fetch(app.url + '/project.sqlite')).status, 404);
  const asset = await (
    await fetch(root + '/assets', { method: 'POST', body: plan, headers: { 'Content-Type': 'image/png' } })
  ).json();
  const rooms = [
    {
      id: 'library',
      name: 'Library',
      polygon: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
    },
  ];
  const state = {
    design: { schemaVersion: 1, geometryRevision: 'reference-frame', instances: [] },
    viewer: { version: '0.4.0' },
    model: {
      schemaVersion: 1,
      levels: [{ id: 'upper', name: 'Upper', elevationMm: 0 }],
      rooms: [
        {
          id: 'library',
          name: 'Library',
          levelId: 'upper',
          polygonMm: [
            [0, 0],
            [3500, 0],
            [3500, 4100],
            [0, 4100],
          ],
        },
      ],
      walls: [
        {
          id: 'front',
          roomIds: ['library'],
          startMm: [0, 0],
          endMm: [3500, 0],
          heightMm: 2500,
          thicknessMm: 150,
        },
      ],
      openings: [],
    },
  };
  const first = await call('/setup', {
    branch: 'main',
    operationId: 'setup',
    state,
    floorPlan: { id: 'floor', assetId: asset.id, rooms },
  });
  const cp = await call('/checkpoints', {
    name: 'Before window',
    revisionId: first.revisionId,
    operationId: 'checkpoint',
  });
  await call('/branches', { name: 'window-option', fromRevisionId: cp.revisionId, operationId: 'branch' });
  const request = {
    branch: 'window-option',
    baseRevisionId: first.revisionId,
    operationId: 'window',
    edits: [
      {
        type: 'add_window',
        id: 'window',
        wallId: 'front',
        widthMm: 700,
        heightMm: 900,
        offsetMm: 200,
        sillMm: 950,
      },
    ],
  };
  const saved = await call('/edits', request);
  assert.deepEqual(await call('/edits', request), saved);
  const opts = await call('/merge-plans', {
    sourceBranch: 'window-option',
    targetBranch: 'main',
    expectedSourceHeadRevisionId: saved.revisionId,
    expectedTargetHeadRevisionId: first.revisionId,
    operationId: 'plan',
  });
  const merged = await call('/merge-plans/' + opts.id + '/commit', { operationId: 'merge', summary: 'Adopt the reviewed design' });
  const revision = await call('/revisions/' + merged.revisionId);
  assert.deepEqual(revision.parentRevisionIds, [first.revisionId, saved.revisionId]);
  assert.equal(revision.state.model.openings[0].id, 'window');
  const retained = revision.state.viewer.buildId;
  assert.match(retained, /^[a-f0-9]{64}$/);
  const frozen = await fetch(root + '/viewers/' + retained + '/design.html');
  assert.equal(frozen.status, 200);
  assert.match(await frozen.text(), /\.\/bundle\//);
  assert.equal((await fetch(root + '/viewers/' + asset.sha256 + '/design.html')).status, 404);
  const raster = await call('/rooms/library/preview?revisionId=' + revision.id);
  assert.equal(raster.revisionId, revision.id);
  assert.equal((await call('/checkpoints/' + cp.id)).revisionId, first.revisionId);
  assert.equal((await call('/revisions/' + first.revisionId)).state.model.openings.length, 0);
  const blob = await fetch(root + '/assets/' + asset.sha256);
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), plan);
  const permit = {
    id: 'window-permit', scope: 'Window placement', status: 'submitted', roomId: 'library',
    frozenRelease: { revisionId: revision.id, artifacts: [{ sha256: asset.sha256, mimeType: 'image/png' }] },
  };
  const frozenPermit = await call('/tools/record_permit', {
    branch: 'main', baseRevisionId: revision.id, operationId: 'submit-window', record: permit,
  });
  const snapshot = join(directory, 'backup'), recovered = join(directory, 'recovered');
  const manifest = await backupProject(directory, snapshot);
  assert.deepEqual(await verifyProjectBackup(snapshot), manifest);
  assert.deepEqual(await restoreProject(snapshot, recovered), manifest);
  const reopened = await startLocalProject({directory: recovered, projectId: 'atrium', port: 0});
  t.after(()=>reopened.close());
  const restoredRoot = reopened.url + '/api/projects/atrium';
  const history = await (await fetch(restoredRoot + '/rooms/library/context?revisionId=' + frozenPermit.revisionId)).json();
  assert.deepEqual(history.records.permits, [permit]);
  const artifact = await fetch(restoredRoot + '/blobs/' + permit.frozenRelease.artifacts[0].sha256);
  assert.equal(artifact.status, 200);
  assert.equal(artifact.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(Buffer.from(await artifact.arrayBuffer()), plan);
});

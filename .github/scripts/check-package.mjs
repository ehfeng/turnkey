import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const run = promisify(execFile);
const hash = (bytes, algorithm, encoding) => createHash(algorithm).update(bytes).digest(encoding);
const json = async path => JSON.parse(await readFile(path, 'utf8'));

async function checkMcp(entry, projectId, version) {
  let id = 0;
  async function rpc(method, params = {}) {
    const response = await fetch(new URL('/mcp', entry), {
      method: 'POST', signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    assert.equal(response.status, 200);
    const message = await response.json();
    assert.equal(message.id, id);
    assert.equal(message.error, undefined);
    return message.result;
  }
  const { tools, _meta } = await rpc('tools/list');
  const catalog = _meta['turnkey.place/catalog'];
  assert.equal(catalog.version, version);
  assert.equal(catalog.toolCount, tools.length);
  assert.match(catalog.fingerprint, /^sha256:[0-9a-f]{64}$/);
  const docs = tools.find(tool => tool.name === 'get_model_documentation');
  assert.ok(docs, 'The installed editor must advertise get_model_documentation.');
  assert.equal(docs.inputSchema.properties.projectId.const, projectId);
  assert.ok(docs.inputSchema.properties.revisionId);
  const overview = await rpc('tools/call', { name: docs.name, arguments: { projectId } });
  assert.equal(overview.isError, false);
  const inspection = overview.structuredContent.workflows.find(group => group.id === 'inspect_design');
  assert.ok(inspection.tools.includes('get_room_context'));
  const names = new Set(tools.map(tool => tool.name));
  assert.ok(overview.structuredContent.workflows.every(group => group.tools.every(tool => names.has(tool))));
  assert.ok(inspection.tools.includes('get_room_edit_context'));
  const roomEdits = await rpc('tools/call', {name:docs.name,arguments:{projectId,topic:'room_edits'}});
  assert.equal(roomEdits.structuredContent.example.tool,'apply_room_edit');
  for (const name of ['get_room_edit_context','evaluate_room_edit','apply_room_edit']) {
    const tool=tools.find(t=>t.name===name);
    assert.equal(tool.annotations.readOnlyHint,name!=='apply_room_edit');
    assert.ok(tool.outputSchema);
  }
  const uri='ui://turnkey/room-edit-'+version+'.html';
  for (const name of ['apply_room_edit','evaluate_room_edit']) {
    const tool=tools.find(t=>t.name===name);
    assert.equal(tool._meta.ui.resourceUri,uri);
    assert.ok(tool.outputSchema.required.includes('displayMode'));
  }
  const card=await rpc('resources/read',{uri});
  assert.match(card.contents[0].text,/ui\/notifications\/tool-result/);
  const batch = tools.find(tool => tool.name === 'apply_project_edits');
  const layouts = tools.find(tool => tool.name === 'evaluate_layouts');
  assert.equal(layouts.inputSchema.properties.candidates.maxItems, 50);
  assert.equal(layouts.annotations.readOnlyHint, true);
  assert.ok(batch.inputSchema.properties.expectedHeadRevisionId);
  const spatial = await rpc('tools/call', { name: docs.name, arguments: {projectId, topic:'tool/evaluate_layouts'} });
  assert.deepEqual(spatial.structuredContent.outputSchema, layouts.outputSchema);
  const operations = batch.inputSchema.properties.edits.items.oneOf;
  const extensions = await rpc('tools/call', { name: docs.name, arguments: { projectId, topic: 'extensions' } });
  assert.deepEqual(extensions.structuredContent.definitions, []);
  assert.ok(!operations.some(op => op.properties.type.const === 'set_extension'));
  assert.ok(operations.find(op => op.properties.type.const === 'add_door')?.properties.faceSide);
  assert.deepEqual(operations.find(op => op.properties.type.const === 'resize_wall')?.properties.classification.enum, ['interior','exterior','auto']);
  assert.equal(operations.find(op => op.properties.type.const === 'add_room')?.properties.outdoor.type, 'boolean');
  for (const name of ['add_room','add_catalog_asset','update_catalog_asset']) assert.ok(operations.some(op => op.properties.type.const === name));
  for (const name of ['add_door','commit_changes','set_working_inputs','get_project_session']) {
    assert.ok(!tools.some(tool => tool.name === name));
  }
  const schema = await rpc('tools/call', { name: docs.name, arguments: { projectId, topic: 'tool/apply_project_edits' } });
  assert.equal(schema.isError, false);
  assert.deepEqual(schema.structuredContent.inputSchema, batch.inputSchema);
  const result = await rpc('tools/call', { name: docs.name, arguments: { projectId, topic: 'coordinates' } });
  assert.equal(result.isError, false);
  assert.match(result.structuredContent.text, /millimeters/);
  for (const name of ['list_branches','prepare_merge','list_proposals','get_proposal','comment_proposal',
    'accept_proposal','decline_proposal','list_decisions','get_decision']) assert.ok(names.has(name),name);
  assert.equal(names.has('commit_merge'),false);
  for (const name of ['accept_proposal','decline_proposal']) {
    const {properties}=tools.find(tool=>tool.name===name).inputSchema;
    assert.ok(properties.choices.items.properties.objectIds);
    assert.ok(properties.supersedesDecisionIds && properties.supersedesChoiceIds);
  }
  const filters=tools.find(tool=>tool.name==='list_decisions').inputSchema.properties;
  for (const field of ['roomId','objectId','branch','outcome']) assert.ok(filters[field],field);
  const branches = await rpc('tools/call', { name: 'list_branches', arguments: { projectId } });
  assert.equal(branches.isError, false);
  assert.equal(branches.structuredContent.projectId, projectId);
  assert.deepEqual(branches.structuredContent.branches, []);
}

async function checkLocalEditor(cli, root, version) {
  const projectId = 'release-smoke';
  const project = join(root, 'database');
  await mkdir(project);
  const server = spawn(process.execPath,
    [cli, 'project', '--project', project, '--project-id', projectId, '--port', '0'],
    { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = new Promise(resolve => server.once('close', resolve));
  const output = createInterface({ input: server.stdout });
  try {
    const [url] = await Promise.race([
      once(output, 'line', { signal: AbortSignal.timeout(30_000) }),
      once(server, 'exit').then(([code, signal]) => {
        throw new Error('Installed editor stopped before listening: ' + (signal ?? code));
      }),
    ]);
    const entry = new URL(url);
    assert.equal(entry.hostname, '127.0.0.1');
    assert.equal(entry.pathname, '/design.html');
    assert.equal(entry.searchParams.get('projectId'), projectId);
    const page = await fetch(entry, { signal: AbortSignal.timeout(10_000) });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /id="workspace"/);

    const branches = await fetch(new URL('/api/projects/' + projectId + '/branches', entry),
      { signal: AbortSignal.timeout(10_000) });
    assert.equal(branches.status, 200);
    assert.deepEqual((await branches.json()).branches, []);
    assert.ok((await stat(join(project, 'project.sqlite'))).isFile());
    await checkMcp(entry, projectId, version);
  } finally {
    output.close();
    server.kill();
    const killTimeout = setTimeout(() => server.kill('SIGKILL'), 5_000);
    try { await closed; } finally { clearTimeout(killTimeout); }
  }
}

// Build as a separate host would, using only files from the installed package.
async function checkHostedBuild(root, installed) {
  const profile = {
    name: 'greenhouse-app', projectId: 'greenhouse',
    projectCoordinator: { script: 'greenhouse-backend', className: 'ProjectCoordinator' },
    projectAssets: 'greenhouse-assets', sourceOutputs: 'greenhouse-outputs',
  };
  await writeFile(join(root, 'profile.json'), JSON.stringify(profile));
  await writeFile(join(root, 'application.mjs'), `
    import { createHostedWorker } from 'turnkey/hosted-worker';
    export function createApplication(...args) {
      if (args.length) throw Error('A standalone Worker uses configured bindings.');
      return createHostedWorker();
    }
  `);
  await run(process.execPath, [join(installed, 'hosted/build-worker.mjs'),
    '--profile', 'profile.json', '--output', 'release', '--host-entry', 'application.mjs'],
    { cwd: root, env: { PATH: process.env.PATH }, timeout: 90_000 });
  const output = join(root, 'release');
  const config = await json(join(output, 'wrangler.json'));
  assert.equal(config.name, profile.name);
  assert.equal(config.main, 'application-worker.mjs');
  const { default: worker } = await import(pathToFileURL(join(output, config.main)));
  const asset = await readFile(join(output, config.assets.directory, 'app/house-review.js'));
  assert.ok(asset.length);
  const response = await worker.fetch(new Request('https://greenhouse.example/app/house-review.js'),
    { ...config.vars, APP_ASSETS: { fetch: () => new Response(asset) } });
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), asset);
}

async function checkPackage(archive) {
  const tar = args => execFileSync('tar', args, { encoding: 'utf8' });
  const files = new Set(tar(['-tzf', archive]).trim().split('\n'));
  const pkg = JSON.parse(tar(['-xzOf', archive, 'package/package.json']));
  const templatePaths = {
    level: ['measurements.csv'],
    room: ['finishes.csv', 'furniture.csv'],
    asset: [],
  };
  const requiredFiles = [
    'bin/api.mjs', 'bin/credentials.mjs', 'server/public-api.mjs', 'server/public-openapi.mjs',
    'server/room-edit-card-mcp.mjs', 'shared/room-edit-card.mjs',
    'server/room-edit-context.mjs', 'server/room-edit-tools.mjs', 'server/room-edits.mjs', 'server/spatial-report.mjs',
    'server/public-schemas.mjs', 'server/layout-tools.mjs', 'docs/public-api.md', 'docs/cli-api.md',
    'skills/turnkey-design/SKILL.md', 'skills/turnkey-design/scripts/compare-layouts.mjs',
    'docs/project-extensions.md', 'shared/project-extensions.mjs', 'server/project-extensions.mjs',
    'docs/project-data.md', 'index.html', 'design.html', 'preview/viewer.mjs', 'preview/project-workspace.mjs',
    'hosted/worker-presence.mjs', 'hosted/project-presence.mjs',
    'preview/camera-presence.mjs', 'preview/collaboration-transport.mjs', 'preview/review-session.mjs',
    'preview/wall-classification.mjs', 'preview/wall-cutaway-spans.mjs', 'preview/wall-sightlines.mjs', 'preview/wall-transparency.mjs',
    'preview/keyboard-hints.mjs', 'preview/keyboard-hint-styles.mjs', 'preview/keyboard-shortcuts.mjs',
    'docs/keyboard-shortcuts.md', 'hosted/public-policies.mjs',
    'server/hosted-request.mjs', 'server/request-origin.mjs', 'server/preview-request.mjs', 'schemas/project-v1.json', 'hosted/worker.mjs', 'hosted/build-worker.mjs',
    'hosted/deploy-worker.mjs', 'hosted/deploy-retained-worker.mjs',
    'server/decision-history.mjs', 'server/decision-scope.mjs', 'server/proposal-history.mjs',
    'shared/permit-history.mjs', 'server/permit-tools.mjs', 'server/project-permits.mjs',
    'server/project-work-history.mjs', 'server/work-history.mjs',
    'server/design-request-events.mjs', 'server/design-event-delivery.mjs', 'server/design-event-mcp.mjs',
    'server/account-home-tools.mjs', 'server/home-deletion-page.mjs', 'hosted/worker-account-mcp.mjs',
    'hosted/worker-mallorn.mjs', 'server/mallorn-house.mjs', 'hosted/public-model.mjs', 'shared/project-region.mjs',
    'hosted/account-deletion-page.mjs', 'hosted/worker-project-members.mjs', 'shared/project-members.mjs',
    'hosted/reviewer-page.mjs', 'server/reviewer-auth.mjs',
    'server/reviewer-home.mjs', 'server/maple-house.mjs', 'shared/reviewer.mjs',
    'shared/saved-view.mjs', 'hosted/browser-saved-view.mjs', 'hosted/browser-share.mjs', 'hosted/browser-share.css',
    'hosted/worker-sharing.mjs', 'server/share-directory.mjs', 'server/share-email.mjs',
    'server/performance-log.mjs', 'hosted/browser-performance.mjs', 'hosted/worker-performance.mjs', 'docs/performance.md',
    'server/mcp-event-webhooks.mjs', 'server/mcp-event-stream.mjs', 'server/mcp-usage.mjs',
    'server/source-container-os.mjs', 'server/source-checkout.mjs', 'server/authoring-still.mjs',
    'server/source-preview-reuse.mjs', 'server/source-record-inputs.mjs', 'server/source-three-math.mjs', 'server/project-object-sizes.mjs',
    'server/source-transfer.mjs', 'server/source-asset-packet.mjs', 'server/source-compute-timing.mjs',
    'server/source-part-plan.mjs', 'server/source-part-cache.mjs', 'server/source-render.mjs', 'server/source-render-host.mjs',
    'server/source-handoff.mjs', 'server/source-part-persistence.mjs', 'bin/audit-source-profile.mjs',
    'server/source-tools.mjs', 'server/authoring-local.mjs', 'server/authoring-child.mjs', 'preview/source-preview.mjs',
    'server/still-lighting.mjs', 'server/still-lighting-browser.mjs', 'preview/still-lighting.mjs',
    'templates/hosted-source/project.wrangler.jsonc', 'templates/hosted-source/compute.wrangler.jsonc',
    'templates/hosted-source/README.md', 'templates/hosted-source/home-backend.mjs',
    'templates/hosted-source/project-worker.mjs', 'templates/hosted-source/compute-worker.mjs',
    ...Object.values(pkg.bin), ...Object.values(pkg.exports),
    ...Object.entries(templatePaths).flatMap(([kind, inputs]) =>
      ['README.md', 'model/build.mjs', ...inputs].map(path => 'templates/' + kind + '/' + path)),
  ];
  for (const path of requiredFiles) {
    assert.ok(files.has('package/' + path.replace(/^\.\//, '')), 'Missing from archive: ' + path);
  }
  console.log('Verified archive inventory for ' + pkg.name + ' ' + pkg.version + ' (' + files.size + ' files).');

  const root = await mkdtemp(join(tmpdir(), 'turnkey-package-smoke-'));
  try {
    const archiveSpec = 'file:turnkey.tgz';
    const consumer = { name: 'turnkey-package-smoke', private: true, dependencies: { [pkg.name]: archiveSpec } };
    const { lockfileVersion, packages: { '': release, ...dependencies } } =
      await json('package-lock.json');
    assert.equal(pkg.name, release.name);
    assert.equal(pkg.version, release.version);
    assert.deepEqual(pkg.dependencies, release.dependencies);
    const copy = join(root, 'turnkey.tgz');
    await copyFile(archive, copy);
    // Preserve the dependency resolutions used for the release, with the archive
    // itself as the consumer's only direct dependency.
    const lock = { name: consumer.name, lockfileVersion, requires: true, packages: {
      '': consumer,
      ['node_modules/' + pkg.name]: { ...release, resolved: archiveSpec,
        integrity: 'sha512-' + hash(await readFile(copy), 'sha512', 'base64') },
      ...dependencies,
    } };
    await writeFile(join(root, 'package.json'), JSON.stringify(consumer));
    await writeFile(join(root, 'package-lock.json'), JSON.stringify(lock));
    execFileSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: root, stdio: 'inherit' });

    const installed = join(root, 'node_modules', pkg.name);
    assert.equal((await json(join(installed, 'package.json'))).version, pkg.version);
    await checkHostedBuild(root, installed);
    console.log('Built and exercised the installed Worker with a separate host entry.');
    // Exercise the installed account Worker and coordinators with synthetic
    // homes, real OAuth and SQLite, and an in-process webhook receiver.
    await mkdir(join(installed,'tests/fixtures'), {recursive:true});
    const smokeTests=['agent-batch-schema.test.mjs','project-model-integrity.test.mjs','project-merge-integrity.test.mjs',
      'home-region.test.mjs','home-region-cleanup.test.mjs','home-region-resilience.test.mjs',
      'home-recovery.test.mjs','home-onboarding.test.mjs','project-directory.test.mjs',
      'signup-region.test.mjs','signup-placement.test.mjs','browser-directory-access.test.mjs','review-layout-access.test.mjs',
      'room-edit-card.test.mjs','room-edit-context.test.mjs','room-edits.test.mjs','room-edit-mcp.test.mjs',
      'public-api.test.mjs','cli-api.test.mjs','layout-tools.test.mjs','openapi.test.mjs',
      'permit-estimate.test.mjs','project-permits.test.mjs','work-history.test.mjs','permit-mcp.test.mjs','permit-hosted.test.mjs',
      'project-extensions.test.mjs','project-extension-api.test.mjs','project-extension-boundaries.test.mjs',
      'project-extension-host.test.mjs','project-extension-merge.test.mjs',
      'project-store.test.mjs','project-collaboration-store.test.mjs','project-backup.test.mjs','project-mcp.test.mjs','render-view-mcp.test.mjs',
      'chatgpt-review.test.mjs','account-connector.test.mjs','mcp-tool-usage.test.mjs','hosted-connector.test.mjs','hosted-origin.test.mjs','account-home-management.test.mjs','home-routing.test.mjs','native-preview.test.mjs','home-purge.test.mjs',
      'account-deletion.test.mjs','account-deletion-page.test.mjs','mallorn-fork.test.mjs','native-review-layout.test.mjs',
      'project-members.test.mjs','project-members-mcp.test.mjs','share-directory.test.mjs','sharing.test.mjs','worktree-cli.test.mjs','incremental-builders.test.mjs',
      'incremental-source.test.mjs','deferred-source-scene.test.mjs','source-working-copies.test.mjs',
      'source-compiler-cache.test.mjs','source-handoff.test.mjs','retained-material-cache.test.mjs',
      'source-material-transfer.test.mjs','source-numeric-input.test.mjs','represented-walls.test.mjs',
      'source-part-persistence.test.mjs','source-profile-audit.test.mjs','mixed-compiler.test.mjs',
      'source-transfer.test.mjs','source-asset-packet.test.mjs','source-asset-reuse.test.mjs','source-checkout.test.mjs','source-search.test.mjs',
      'source-prepack.test.mjs','source-container-readiness.test.mjs','source-cloudflare.test.mjs','source-record-inputs.test.mjs',
      'reviewer-home.test.mjs','reviewer-auth.test.mjs','reviewer-mcp.test.mjs','reviewer-copy.test.mjs',
      'archived-home-revocation.test.mjs','design-request-mcp.test.mjs','source-os-workflow.test.mjs','source-container-snapshots.test.mjs'];
    for (const path of [...smokeTests,'fixtures/maple-house.mjs','fixtures/native-home.mjs','fixtures/home-app.mjs',
        'fixtures/asset-transfer.mjs','fixtures/compiler-cache.mjs']) {
      await copyFile(join('tests',path),join(installed,'tests',path));
    }
    execFileSync(process.execPath,['--test',...smokeTests.map(path=>join('tests',path))],{cwd:installed,stdio:'inherit'});
    const project = join(root, 'starter');
    for (const [kind, target] of Object.entries({
      level: 'house/levels/mezzanine', room: 'rooms/reading-alcove', asset: 'assets/oak-bench',
    })) {
      const destination = join(project, target);
      await mkdir(dirname(destination), { recursive: true });
      await cp(join(installed, 'templates', kind), destination, { recursive: true });
    }
    // The packaged room imports both public geometry and furniture helpers.
    const roomBuilder = join(project, 'rooms/reading-alcove/model/build.mjs');
    const originalRoom = await readFile(roomBuilder, 'utf8');
    const linkedRoom = originalRoom.replace("export const levelId = '';", "export const levelId = 'mezzanine';");
    assert.notEqual(linkedRoom, originalRoom, 'The packaged room starter needs a level ID placeholder.');
    await writeFile(roomBuilder, linkedRoom);
    // The validator checks tracked files against the project size limit.
    await run('git', ['init', '-q', '-b', 'main'], { cwd: project });
    await run('git', ['add', 'assets', 'house', 'rooms'], { cwd: project });

    const cli = join(root, 'node_modules/.bin/turnkey');
    for (const command of ['validate', 'build']) {
      const { stderr } = await run(process.execPath, [cli, command, '--project', project],
        { cwd: root, timeout: 60_000 });
      if (stderr) process.stderr.write(stderr);
    }
    assert.match(await readFile(join(project, 'dist/index.html'), 'utf8'), /id="scene"/);
    assert.match(await readFile(join(project, 'dist/design.html'), 'utf8'), /id="workspace"/);
    const manifest = await json(join(project, 'dist/turnkey-viewer.json'));
    assert.equal(manifest.buildId, hash(JSON.stringify(manifest.files), 'sha256', 'hex'));
    console.log('Validated and built the installed room, level and asset starters.');

    await checkLocalEditor(cli, root, pkg.version);
    console.log('Opened the installed database editor, discovered MCP tools and read the project documentation and branches.');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv.length !== 3) throw new Error('Usage: node .github/scripts/check-package.mjs ARCHIVE.tgz');
await checkPackage(resolve(process.argv[2]));

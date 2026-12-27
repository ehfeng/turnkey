#!/usr/bin/env node
import { resolve } from 'node:path';
import { stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';

async function main() {
  if (['login','logout','api'].includes(process.argv[2])) {
    const {accountCommand}=await import('./api.mjs');
    try {
      const result=await accountCommand(process.argv[2],process.argv.slice(3));
      if(result!==undefined) console.log(JSON.stringify(result,null,2));
    } catch(error) {
      console.error(JSON.stringify({error:{code:'cli_error',message:error.message}}));
      process.exitCode=1;
    }
    return;
  }
  if (process.argv[2]==='collections') {
    const {collections}=await import('./collections.mjs');
    console.log(JSON.stringify(await collections(process.argv.slice(3)),null,2));
    return;
  }
  if (process.argv[2]==='prepare-source') {
    const {prepareSourceCommand}=await import('../server/prepare-captured-source.mjs');
    console.log(JSON.stringify(prepareSourceCommand(process.argv.slice(3)),null,2));
    return;
  }
  if (process.argv[2]==='worktree') {
    const {worktree}=await import('./worktree.mjs');
    console.log(JSON.stringify(await worktree(process.argv.slice(3)),null,2));
    return;
  }
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    project: { type: 'string', default: '.' }, 'project-id': {type:'string'}, output: {type:'string'}, port: { type: 'string' }, host: { type: 'string' }, help: { type:'boolean', short:'h' }
  }});
  const usage = 'Usage: turnkey <dev|build|serve-build|validate|project|login|logout|api|worktree|prepare-source|collections|backup|verify-backup|restore> [--project PATH] [--host HOST] [--port PORT] [--project-id ID] [--output PATH]';
  if (values.help) { console.log(usage); return; }
  if (positionals.length !== 1 || !['dev','build','serve-build','validate','project','backup','verify-backup','restore'].includes(positionals[0])) throw new Error(usage);
  const root = resolve(values.project);
  if (!(await stat(root)).isDirectory()) throw new Error('Expected a project directory: ' + root);
  const command = positionals[0];
  if (['backup','verify-backup','restore'].includes(command)) {
    const {backupProject,verifyProjectBackup,restoreProject} = await import('../server/project-backup.mjs');
    if (command !== 'verify-backup' && !values.output) throw new Error('Supply --output with a new backup directory.');
    const manifest = command === 'verify-backup' ? await verifyProjectBackup(root) :
      await (command==='backup' ? backupProject : restoreProject)(root,resolve(values.output));
    console.log(JSON.stringify(manifest));
    return;
  }
  if (command === 'project') {
    if (values.host && values.host !== '127.0.0.1') throw new Error('The local project editor binds to 127.0.0.1.');
    const port = values.port === undefined ? 4173 : Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port.');
    const { startLocalProject } = await import('../server/local-project.mjs');
    const server = await startLocalProject({directory:root,projectId:values['project-id'],port});
    console.log(server.url + '/design.html?' + new URLSearchParams({projectId:values['project-id']}));
    process.once('SIGINT', () => { void server.close(); });
    process.once('SIGTERM', () => { void server.close(); });
    return;
  }
  if (command === 'validate') {
    const { validateProject } = await import('../lib/validate.mjs');
    const report = await validateProject(root);
    for (const warning of report.warnings) console.warn(warning);
    for (const error of report.errors) console.error(error);
    if (report.errors.length) process.exitCode = 1;
    return;
  }
  const { build, createServer, preview } = await import('vite');
  const { createProjectConfig } = await import('../lib/project-config.mjs');
  const config = await createProjectConfig(root);
  if (command === 'build') { await build(config); return; }
  const address = {};
  if (values.port !== undefined) {
    address.port = Number(values.port);
    if (!Number.isInteger(address.port) || address.port < 0 || address.port > 65535) throw new Error('Invalid port: ' + values.port);
  }
  if (values.host) address.host = values.host;
  const server = command === 'dev' ? await createServer({ ...config, server: { ...config.server, ...address } }) :
    await preview({ ...config, preview: { host:'localhost', ...address } });
  if (command === 'dev') await server.listen();
  server.printUrls();
  server.bindCLIShortcuts?.({ print: true });
}
main().catch(error => { console.error(error); process.exitCode = 1; });

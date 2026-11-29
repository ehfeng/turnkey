// The local project server writes immutable blobs before publishing their SQLite
// references. Read the file list from the consistent copy, never from the live DB.
import {createHash} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {access, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath} from 'node:url';

async function hashFile(path, destination) {
  if (!(await lstat(path)).isFile()) throw Error('Expected a regular file: '+basename(path));
  const digest = createHash('sha256');
  let size = 0;
  const count = chunk => {digest.update(chunk);size+=chunk.length;};
  const stream = createReadStream(path);
  if (destination) {
    const verify = new Transform({transform(chunk,_encoding,next){count(chunk);next(null,chunk);}});
    await pipeline(stream,verify,createWriteStream(destination,{flags:'wx',mode:0o600}));
  } else {
    for await (const chunk of stream) count(chunk);
  }
  return {sha256:digest.digest('hex'),size};
}

function inventory(db, pruneStaging) {
  const checks = db.prepare('PRAGMA integrity_check').all();
  if (checks.length !== 1 || checks[0].integrity_check !== 'ok') throw Error('Project database failed its integrity check.');
  const projects = db.prepare('SELECT DISTINCT project FROM project_branches ORDER BY project').all().map(r=>r.project);
  const files = db.prepare('SELECT DISTINCT sha256 AS key,sha256,byte_length FROM project_retained_blobs ORDER BY sha256').all();
  const hasTable = table => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  if (hasTable('project_uploads')) {
    const tables = [['project_components','content'],['project_merge_plans','document']].filter(([table])=>hasTable(table));
    const lookups = tables.map(([table,col]) => db.prepare(`SELECT 1 FROM ${table} r,json_tree(r.${col}) node WHERE r.project=? AND node.type='text' AND node.atom IN (?,?,?) LIMIT 1`));
    for (const row of db.prepare('SELECT * FROM project_uploads ORDER BY physical_key').all()) {
      const metadata = JSON.parse(row.metadata);
      const retained = row.status === 'ready' && (row.expires === null || lookups.some(s=>s.get(row.project,row.id,metadata.storageKey,metadata.sha256)));
      if (!retained) {
        if (!pruneStaging) throw Error('Unexpected staging record in backup.');
        db.prepare('DELETE FROM project_uploads WHERE project=? AND physical_key=?').run(row.project,row.physical_key);
        continue;
      }
      const prefix = 'uploads/'+encodeURIComponent(row.project)+'/';
      const key = row.physical_key;
      if (!key.startsWith(prefix) || !/^[a-f0-9-]{36}$/i.test(key.slice(prefix.length)) || ['.','..'].includes(row.project)) throw Error('Invalid upload generation key.');
      if (pruneStaging) db.prepare('UPDATE project_uploads SET expires=NULL WHERE project=? AND physical_key=?').run(row.project,key);
      files.push({key,sha256:metadata.sha256,byte_length:null});
    }
  }
  return {projects,files};
}

async function verifyFiles(snapshot, blobRoot, dest) {
  const db = new DatabaseSync(snapshot,{readOnly:!dest});
  let list;
  try {list=inventory(db,Boolean(dest));} finally {db.close();}
  let bytes = 0;
  for (const entry of list.files) {
    if (!/^[a-f0-9]{64}$/.test(entry.sha256)) throw Error('Invalid retained file digest.');
    const target = dest && join(dest,entry.key);
    if (target) await mkdir(dirname(target),{recursive:true,mode:0o700});
    const actual = await hashFile(join(blobRoot,entry.key),target);
    if (actual.sha256 !== entry.sha256 || (entry.byte_length !== null && actual.size !== entry.byte_length)) {
      throw Error('Retained blob content differs from its database reference: '+entry.sha256);
    }
    bytes += actual.size;
  }
  return {projects:list.projects,files:list.files.length,bytes};
}

export async function backupProject(source, output) {
  const original = resolve(source), target = resolve(output);
  try {await access(target);throw Error('Backup destination already exists.');}
  catch(error) {if(error.code !== 'ENOENT') throw error;}
  await mkdir(dirname(target),{recursive:true});
  const temporary = await mkdtemp(join(dirname(target),'.turnkey-backup-'));
  try {
    const db = new DatabaseSync(join(original,'project.sqlite'),{readOnly:true});
    try {db.prepare('VACUUM INTO ?').run(join(temporary,'project.sqlite'));}
    finally {db.close();}
    await mkdir(join(temporary,'blobs'),{mode:0o700});
    const summary = await verifyFiles(join(temporary,'project.sqlite'),join(original,'blobs'),join(temporary,'blobs'));
    const database = await hashFile(join(temporary,'project.sqlite'));
    const manifest = {schemaVersion:1,...summary,database};
    await writeFile(join(temporary,'backup.json'),JSON.stringify(manifest,null,2)+'\n',{mode:0o600,flag:'wx'});
    await rename(temporary,target);
    return manifest;
  } finally {await rm(temporary,{recursive:true,force:true});}
}

export async function verifyProjectBackup(directory) {
  const manifest = JSON.parse(await readFile(join(directory,'backup.json'),'utf8'));
  const database = await hashFile(join(directory,'project.sqlite'));
  if (manifest.schemaVersion !== 1 || database.sha256 !== manifest.database?.sha256 || database.size !== manifest.database?.size) throw Error('Project database differs from its backup manifest.');
  const summary = await verifyFiles(join(directory,'project.sqlite'),join(directory,'blobs'));
  if (summary.bytes !== manifest.bytes || summary.files !== manifest.files || JSON.stringify(summary.projects)!==JSON.stringify(manifest.projects)) throw Error('Retained file inventory differs from its backup manifest.');
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [source,output] = process.argv.slice(2);
    if(!source) throw Error('Usage: node project-backup.mjs SOURCE NEW_BACKUP or node project-backup.mjs BACKUP');
    console.log(JSON.stringify(output ? await backupProject(source,output) : await verifyProjectBackup(source),null,2));
  } catch(error) {console.error(error.message);process.exitCode=1;}
}

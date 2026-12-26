// The local project server writes immutable blobs before publishing their SQLite
// references. Read the file list from the consistent copy, never from the live DB.
import {createHash} from 'node:crypto';
import {constants, createReadStream} from 'node:fs';
import {access, chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {sourcePath} from './source-paths.mjs';
import {collectionRoots,directoryCollectionStore,transferCollections} from './project-collections.mjs';
import {copy} from '../shared/project.mjs';
import {checkProjectExtensions} from '../shared/project-extensions.mjs';
import {fileURLToPath} from 'node:url';

const execute=promisify(execFile);
const sha256=value=>createHash('sha256').update(value).digest('hex');

async function hashFile(path, destination) {
  if (!(await lstat(path)).isFile()) throw Error('Expected a regular file: '+basename(path));
  const digest = createHash('sha256');
  let size = 0;
  if (destination) {
    // Prefer an independent copy-on-write file for large immutable assets.
    // Filesystems without cloning support perform an ordinary exclusive copy.
    await copyFile(path,destination,constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await chmod(destination,0o600);
  }
  for await (const chunk of createReadStream(destination ?? path)) {digest.update(chunk);size+=chunk.length;}
  return {sha256:digest.digest('hex'),size};
}

// SQLite's integrity_check cannot follow project-scoped IDs embedded in JSON.
function checkHistory(db, hasTable) {
  if (!hasTable('project_revisions')) return;
  const refs = [
    'SELECT project,head AS id FROM project_branches',
    "SELECT r.project,p.value FROM project_revisions r,json_each(r.document,'$.parentRevisionIds') p",
  ];
  if (hasTable('project_checkpoints')) refs.push("SELECT project,json_extract(document,'$.revisionId') FROM project_checkpoints");
  if (hasTable('source_migration_bindings')) refs.push('SELECT project,revision FROM source_migration_bindings');
  if (hasTable('source_drafts')) {
    refs.push('SELECT project,base FROM source_drafts');
    if (db.prepare(`SELECT 1 FROM source_drafts d LEFT JOIN source_versions v
        ON v.project=d.project AND v.draft=d.id AND v.version=d.version
        WHERE v.draft IS NULL LIMIT 1`).get()) throw Error('Missing version referenced by a project draft.');
  }
  if (db.prepare(`SELECT 1 FROM (${refs.join(' UNION ALL ')}) ref
      LEFT JOIN project_revisions r ON r.project=ref.project AND r.id=ref.id
      WHERE r.id IS NULL LIMIT 1`).get()) throw Error('Missing revision referenced by project history.');
  if (db.prepare(`SELECT 1 FROM project_revisions r, json_each(r.document,'$.components') ref
      LEFT JOIN project_components c ON c.project=r.project AND c.id=ref.value AND c.kind=ref.key
      WHERE c.id IS NULL LIMIT 1`).get()) throw Error('Missing component referenced by project history.');
}

function inventory(db, pruneStaging) {
  const checks = db.prepare('PRAGMA integrity_check').all();
  if (checks.length !== 1 || checks[0].integrity_check !== 'ok') throw Error('Project database failed its integrity check.');
  const projects = db.prepare('SELECT DISTINCT project FROM project_branches ORDER BY project').all().map(r=>r.project);
  const metadata=db.prepare('SELECT project,sha256,byte_length,mime_type FROM project_retained_blobs').all();
  const known=new Map(metadata.map(row=>[JSON.stringify([row.project,row.sha256]),row]));
  const uploads=new Set();
  const files = db.prepare('SELECT DISTINCT sha256 AS key,sha256,byte_length FROM project_retained_blobs ORDER BY sha256').all();
  const hasTable = table => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  checkHistory(db,hasTable);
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
      uploads.add(JSON.stringify([row.project,metadata.sha256]));
      files.push({key,sha256:metadata.sha256,byte_length:null});
    }
  }
  const frozen=[],collections=[];
  const builds=new Set();
  const commits=new Set(), dependencies=new Set(), outputs=new Map();
  function sourceCommit(oid, target=commits) {
    if (!/^[a-f0-9]{40}$/.test(oid)) throw Error('Invalid retained source commit.');
    target.add(oid);
  }
  function sourceOutput({outputId:id,sceneFingerprint}) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Invalid retained source preview ID.');
    const previous=outputs.get(id);
    if (previous!==undefined && sceneFingerprint!=null && previous!==sceneFingerprint)
      throw Error('Conflicting scene fingerprints for a retained source preview.');
    outputs.set(id,sceneFingerprint ?? previous);
  }
  // Some captured geometry is only referenced by a migration binding.
  function checkBinding(project,binding) {
    sourceCommit(binding.baselineCommit,dependencies);
    for (const hash of Object.values(binding.presentationAssets??{})) requireBlob(project,hash);
    for (const scope of Object.values(binding.roomScopes??{})) {
      for (const surfaces of [scope.walls,scope.floors,scope.parts]) {
        for (const surface of Object.values(surfaces??{})) requireBlob(project,surface.sha256);
      }
    }
  }
  // The seed may be the only pin before the first working copy is opened.
  if (hasTable('source_seeds')) for(const row of db.prepare('SELECT commit_id FROM source_seeds').iterate())
    sourceCommit(row.commit_id,dependencies);
  if (hasTable('source_migration_bindings')) for(const row of db.prepare('SELECT project,document FROM source_migration_bindings').iterate())
    checkBinding(row.project,JSON.parse(row.document));
  if (hasTable('source_versions')) for(const row of db.prepare('SELECT document FROM source_versions').iterate()) {
    const version=JSON.parse(row.document);
    sourceCommit(version.commit);
    if (version.baseCommit) sourceCommit(version.baseCommit,dependencies);
  }
  if (hasTable('source_builds')) for(const row of db.prepare('SELECT result FROM source_builds').iterate()) {
    const build=JSON.parse(row.result);
    if (build.status==='ready') sourceOutput(build);
  }
  function requireBlob(project,sha,allowUpload=false) {
    const key=JSON.stringify([project,sha]);
    if(!known.has(key) && !(allowUpload && uploads.has(key))) throw Error('Missing retained blob metadata for '+String(sha)+' in '+project);
  }
  if(hasTable('project_viewer_files')) {
    const groups=new Map();
    for (const row of db.prepare('SELECT * FROM project_viewer_files').all()) {
      requireBlob(row.project,row.sha256);
      const blob=known.get(JSON.stringify([row.project,row.sha256])), key=JSON.stringify([row.project,row.build]);
      if (!groups.has(key)) groups.set(key,[]);
      groups.get(key).push({path:row.path,sha256:row.sha256,byteLength:blob.byte_length,mimeType:blob.mime_type});
    }
    for(const [key,entries] of groups) {
      // The viewer build ID covers every path and digest, including deletion
      // of a registry row whose bytes might still be used by another build.
      entries.sort((a,b)=>a.path==='design.html'?-1:b.path==='design.html'?1:a.path<b.path?-1:1);
      if (entries[0].path !== 'design.html' || createHash('sha256').update(JSON.stringify(entries)).digest('hex')!==JSON.parse(key)[1]) throw Error('Incomplete retained viewer build manifest.');
      builds.add(key);
    }
  }
  if(hasTable('project_source_entries')) {
    for(const row of db.prepare('SELECT DISTINCT project,sha256 FROM project_source_entries WHERE sha256 IS NOT NULL').all()) requireBlob(row.project,row.sha256);
  }
  function checkComponent(project,kind,data) {
    // Verify even unknown namespaces without requiring the originating fork.
    if (kind==='extensions') return checkProjectExtensions(copy({extensions:data}).extensions);
    if (!data) return;
    if (kind==='source') {
      sourceCommit(data.commit);
      if (data.build) sourceOutput(data.build);
    }
    if (kind==='boards') for(const a of data.assets??[]) requireBlob(project,a.sha256,true);
    if (kind==='catalog') for(const a of Object.values(data.assets??{})) if(a.sha256) requireBlob(project,a.sha256,true);
    if (kind==='model' || kind==='design') {
      for(const item of (kind==='model'?data.meshes:data.instances)??[]) {
        const match=/^(?:sha256:)?([a-f0-9]{64})$/.exec(item.assetRevision);
        if (match) requireBlob(project,match[1],true);
      }
    }
    if (kind==='viewer') {
      if(data.packageSha256) requireBlob(project,data.packageSha256,true);
      if(data.archive?.sha256) requireBlob(project,data.archive.sha256);
      if(data.buildId && !builds.has(JSON.stringify([project,data.buildId]))) throw Error('Missing retained viewer build manifest.');
    }
    if (kind==='records') {
      collections.push(...collectionRoots(project,data));
      for(const e of data.evidence??[]) {
        if(e.sha256) requireBlob(project,e.sha256,true);
        const image=/^image:([a-f0-9]{64})$/.exec(e.assetId);
        if(image) requireBlob(project,image[1],true);
      }
      for(const release of data.releases??[]) {
        if(release.manifestSha256) requireBlob(project,release.manifestSha256);
        for(const file of release.artifacts??[]) requireBlob(project,file.sha256,true);
      }
      for(const item of data.permits??[]) for(const file of item.frozenRelease?.artifacts??[]) requireBlob(project,file.sha256,true);
    }
    if (kind==='importProvenance') {
      if (data.sourceBindings?.baselineCommit) checkBinding(project,data.sourceBindings);
      for(const ref of [data.meshInventory,data.legacyArchive,data.historyIndex,data.frozenViewer?.index]) if(ref) requireBlob(project,ref.sha256);
      if(data.frozenViewer?.index) frozen.push({project,sha256:data.frozenViewer.index.sha256,fileCount:data.frozenViewer.fileCount});
    }
  }
  if(hasTable('project_components')) {
    for(const row of db.prepare('SELECT project,kind,content FROM project_components').iterate()) checkComponent(row.project,row.kind,JSON.parse(row.content));
  }
  if(hasTable('project_merge_plans')) {
    for(const row of db.prepare('SELECT project,document FROM project_merge_plans').iterate()) {
      const {candidate,validation}=JSON.parse(row.document);
      for(const [kind,content] of Object.entries(candidate??{})) {
        // A blocked merge can exceed aggregate extension limits even though
        // both accepted revisions are valid. Preserve it as a rejected plan.
        if (kind==='extensions' && validation?.valid===false) continue;
        checkComponent(row.project,kind,content);
      }
    }
  }
  // Keep the v1 manifest's accepted/draft commit list stable. Verify all
  // additional pins from the hashed database against the same mirror.
  const pins=new Set([...commits,...dependencies]);
  return {projects,files,frozen,collections,requireBlob,pins,commits:[...commits].sort(),outputs:[...outputs.keys()].sort(),fingerprints:outputs};
}

async function git(args) {
  return (await execute('git',['-c','core.hooksPath=/dev/null',...args],{
    env:{PATH:process.env.PATH,LC_ALL:'C',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0'},
    maxBuffer:32*1024*1024,
  })).stdout;
}

async function sourceFiles(list,root,destination) {
  if (!list.pins.size && !list.outputs.length) return null;
  let repo=join(root,'source.git');
  if (!(await lstat(repo)).isDirectory()) throw Error('Missing local source repository.');
  if (destination) {
    const clone=join(destination,'source.git');
    await git(['clone','--mirror','--no-local',repo,clone]);
    await git(['--git-dir',clone,'config','--remove-section','remote.origin']);
    repo=clone;
  }
  await git(['--git-dir',repo,'fsck','--strict','--no-dangling']);
  for (const commit of list.pins) await git(['--git-dir',repo,'cat-file','-e',commit+'^{commit}']);
  const refs=await git(['--git-dir',repo,'for-each-ref','--sort=refname','--format=%(refname) %(objectname)']);
  const head=(await git(['--git-dir',repo,'rev-parse','HEAD'])).trim();
  let previewFiles=0, previewBytes=0;
  for (const id of list.outputs) {
    const input=join(root,'source-previews',id),output=destination&&join(destination,'source-previews',id);
    const manifest=JSON.parse(await readFile(join(input,'manifest.json'),'utf8'));
    if (!manifest.files || typeof manifest.files!=='object' || Array.isArray(manifest.files)) throw Error('Invalid preview file manifest.');
    const paths=Object.keys(manifest.files).sort();
    const files=Object.fromEntries(paths.map(path=>[path,manifest.files[path]]));
    if (!paths.length || sha256(JSON.stringify(files))!==id) throw Error('Retained preview manifest differs from its output ID.');
    const fingerprint=list.fingerprints.get(id);
    if (fingerprint!==undefined && fingerprint!==files['scene.json']) throw Error('Retained preview differs from the recorded scene fingerprint.');
    for (const path of paths) {
      sourcePath(path);
      if (path==='manifest.json' || !/^[a-f0-9]{64}$/.test(files[path])) throw Error('Invalid retained preview entry.');
      const target=output && join(output,path);
      if (target) await mkdir(dirname(target),{mode:0o700,recursive:true});
      const actual=await hashFile(join(input,path),target);
      if (actual.sha256!==files[path]) throw Error('Retained preview file differs: '+path);
      previewFiles++;
      previewBytes+=actual.size;
    }
    if (output) await writeFile(join(output,'manifest.json'),JSON.stringify({files}),{mode:0o600,flag:'wx'});
  }
  return {commits:list.commits,head,refsSha256:sha256(refs),outputs:list.outputs,previewFiles,previewBytes};
}

async function verifyFiles(snapshot, blobRoot, dest, pruneStaging = false) {
  const db = new DatabaseSync(snapshot,{readOnly:!pruneStaging});
  let list;
  try {list=inventory(db,pruneStaging);} finally {db.close();}
  for(const ref of list.frozen) {
    const index=JSON.parse(await readFile(join(blobRoot,ref.sha256),'utf8'));
    const files=Object.values(index.files??{});
    if(!index.files?.['index.html'] || files.length!==ref.fileCount) throw Error('Incomplete frozen viewer file index.');
    for(const file of files) list.requireBlob(ref.project,file.sha256);
  }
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
  const source=await sourceFiles(list,dirname(blobRoot),dest&&dirname(dest));
  const collections=list.collections.length && await transferCollections(list.collections,
    directoryCollectionStore(dirname(blobRoot)),dest && directoryCollectionStore(dirname(dest)));
  return {projects:list.projects,files:list.files.length,bytes,...(source?{source}:{}),...(collections?{collections}:{})};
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
    const summary = await verifyFiles(join(temporary,'project.sqlite'),join(original,'blobs'),join(temporary,'blobs'),true);
    const database = await hashFile(join(temporary,'project.sqlite'));
    const manifest = {schemaVersion:1,...summary,database};
    await writeFile(join(temporary,'backup.json'),JSON.stringify(manifest,null,2)+'\n',{mode:0o600,flag:'wx'});
    await rename(temporary,target);
    return manifest;
  } finally {await rm(temporary,{recursive:true,force:true});}
}

function checkSummary(summary, manifest) {
  if (['files','bytes','projects','source','collections'].some(key => JSON.stringify(summary[key]) !== JSON.stringify(manifest[key])))
    throw Error('Retained file inventory differs from its backup manifest.');
}

export async function verifyProjectBackup(directory) {
  const manifest = JSON.parse(await readFile(join(directory,'backup.json'),'utf8'));
  const database = await hashFile(join(directory,'project.sqlite'));
  if (manifest.schemaVersion !== 1 || database.sha256 !== manifest.database?.sha256 || database.size !== manifest.database?.size) throw Error('Project database differs from its backup manifest.');
  const summary = await verifyFiles(join(directory,'project.sqlite'),join(directory,'blobs'));
  checkSummary(summary,manifest);
  return manifest;
}

// Verify the copied bytes and snapshot database against the original manifest.
// The backup is opened read-only and remains independently verifiable.
export async function restoreProject(source,output) {
  const original=resolve(source),target=resolve(output);
  try {await access(target);throw Error('Restore destination already exists.');}
  catch(error) {if(error.code!=='ENOENT') throw error;}
  const manifest=JSON.parse(await readFile(join(original,'backup.json'),'utf8'));
  await mkdir(dirname(target),{recursive:true});
  const temporary=await mkdtemp(join(dirname(target),'.turnkey-restore-'));
  try {
    const snapshot=join(temporary,'project.sqlite');
    const actual=await hashFile(join(original,'project.sqlite'),snapshot);
    if(manifest.schemaVersion!==1 || actual.sha256!==manifest.database?.sha256 || actual.size!==manifest.database?.size) throw Error('Project database differs from its backup manifest.');
    await mkdir(join(temporary,'blobs'),{mode:0o700});
    const summary=await verifyFiles(snapshot,join(original,'blobs'),join(temporary,'blobs'));
    checkSummary(summary,manifest);
    await rename(temporary,target);
    return manifest;
  } finally {await rm(temporary,{recursive:true,force:true});}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [source,output] = process.argv.slice(2);
    if(!source) throw Error('Usage: node project-backup.mjs SOURCE NEW_BACKUP or node project-backup.mjs BACKUP');
    console.log(JSON.stringify(output ? await backupProject(source,output) : await verifyProjectBackup(source),null,2));
  } catch(error) {console.error(error.message);process.exitCode=1;}
}

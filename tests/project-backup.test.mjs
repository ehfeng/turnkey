import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,rm,writeFile,readFile,access} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
import {createProjectStore} from '../server/project-store.mjs';
import {backupProject,verifyProjectBackup,restoreProject} from '../server/project-backup.mjs';

test('source backup reopens accepted and draft Git objects plus the exact built preview',async t=>{
  const root=await mkdtemp(join(tmpdir(),'source-backup-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const live=join(root,'live'),backup=join(root,'backup'),restored=join(root,'restored'),work=join(root,'author');
  await mkdir(join(live,'blobs'),{recursive:true});
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','user.name=Fixture','-c','user.email=fixture@example.org',...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','-b','main',work);
  const commit=async text=>{
    await writeFile(join(work,'build.mjs'),text); git('-C',work,'add','build.mjs');
    git('-C',work,'commit','-m','fixture');
    return git('-C',work,'rev-parse','HEAD');
  };
  const first=await commit('first'),second=await commit('draft');
  git('clone','--bare','--no-local',work,join(live,'source.git'));
  const data=Buffer.from('preview'),hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  const files={'index.html':hash(data),'scene.json':hash('{}')},outputId=hash(JSON.stringify(files));
  const preview=join(live,'source-previews',outputId);
  await mkdir(preview,{recursive:true});await writeFile(join(preview,'index.html'),data);
  await writeFile(join(preview,'manifest.json'),JSON.stringify({files}));
  await writeFile(join(preview,'scene.json'),'{}');
  const db=new DatabaseSync(join(live,'project.sqlite'));
  db.exec('CREATE TABLE project_components(project,kind,content); CREATE TABLE project_retained_blobs(project,sha256,byte_length,mime_type); CREATE TABLE project_branches(project,name,head); CREATE TABLE source_versions(document);');
  db.prepare('INSERT INTO project_components VALUES(?,?,?)').run('studio','source',JSON.stringify({commit:first,build:{outputId,sceneFingerprint:files['scene.json']}}));
  db.prepare('INSERT INTO source_versions VALUES (?)').run(JSON.stringify({commit:second}));
  db.close();
  const manifest=await backupProject(live,backup);
  assert.deepEqual(manifest.source.commits,[first,second].sort());
  assert.deepEqual(await verifyProjectBackup(backup),manifest);
  assert.deepEqual(await restoreProject(backup,restored),manifest);
  assert.equal(git('--git-dir',join(restored,'source.git'),'show',second+':build.mjs'),'draft');
  assert.deepEqual(await readFile(join(restored,'source-previews',outputId,'index.html')),data);
  const changed=new DatabaseSync(join(live,'project.sqlite'));
  changed.prepare('UPDATE project_components SET content=?').run(JSON.stringify({commit:first,build:{outputId,sceneFingerprint:hash('other')}}));
  changed.close();
  await assert.rejects(backupProject(live,join(root,'mismatch')),/scene fingerprint/i);
  await writeFile(join(backup,'source-previews',outputId,'index.html'),'changed');
  await assert.rejects(verifyProjectBackup(backup),/preview file differs/);
});

test('restore includes immutable releases and attached staged uploads, omitting unreferenced uploads', async t => {
  const root = await mkdtemp(join(tmpdir(),'project-backup-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const source=join(root,'live'), target=join(root,'saved');
  await mkdir(join(source,'blobs','uploads','fixture'),{recursive:true});
  const bytes=Buffer.from('retained evidence'), digest=createHash('sha256').update(bytes).digest('hex');
  const asset = {id:'image:'+digest,storageKey:'images/'+digest,sha256:digest};
  const generation='uploads/fixture/'+crypto.randomUUID();
  await writeFile(join(source,'blobs',digest),bytes);
  await writeFile(join(source,'blobs',generation),bytes);
  const live=new DatabaseSync(join(source,'project.sqlite'));
  t.after(()=>live.close());
  live.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE project_branches(project TEXT, name TEXT, head TEXT);
    INSERT INTO project_branches VALUES('fixture','main','r2');
    CREATE TABLE project_retained_blobs(project TEXT,sha256 TEXT,mime_type TEXT,byte_length INTEGER);
    CREATE TABLE project_components(project TEXT,kind TEXT,content TEXT);
    CREATE TABLE project_uploads(project TEXT, physical_key TEXT,id TEXT,metadata TEXT,status TEXT,expires INTEGER);
    CREATE TABLE project_checkpoints(id TEXT, revision TEXT);
    INSERT INTO project_checkpoints VALUES('milestone','r1');`);
  live.prepare('INSERT INTO project_retained_blobs VALUES(?,?,?,?)').run('fixture',digest,'text/plain',bytes.length);
  live.prepare('INSERT INTO project_components VALUES(?,?,?)').run('fixture','boards',JSON.stringify({assets:[asset],pins:[{id:'p',assetId:asset.id}]}));
  const add=live.prepare('INSERT INTO project_uploads VALUES(?,?,?,?,?,?)');
  add.run('fixture',generation,asset.id,JSON.stringify(asset),'ready',123);
  add.run('fixture','uploads/fixture/'+crypto.randomUUID(),'unused','{}','writing',123);
  const manifest=await backupProject(source,target);
  assert.equal(manifest.files,2);
  assert.deepEqual(await verifyProjectBackup(target),manifest);
  assert.equal(live.prepare('SELECT COUNT(*) AS n FROM project_uploads').get().n,2);
  const restored=new DatabaseSync(join(target,'project.sqlite'),{readOnly:true});
  assert.deepEqual([...restored.prepare('SELECT revision FROM project_checkpoints').all()].map(r=>r.revision),['r1']);
  assert.equal(restored.prepare('SELECT COUNT(*) AS n FROM project_uploads').get().n,1);
  assert.equal(restored.prepare('SELECT expires FROM project_uploads').get().expires,null);
  restored.close();
  const work=join(root,'work');
  assert.deepEqual(await restoreProject(target,work),manifest);
  const writable=new DatabaseSync(join(work,'project.sqlite'));
  writable.exec("UPDATE project_branches SET head='r3'");writable.close();
  assert.deepEqual(await verifyProjectBackup(target),manifest);
  const bad=live.prepare('INSERT INTO project_components VALUES(?,?,?)');
  bad.run('fixture','boards',JSON.stringify({assets:[{...asset,sha256:'f'.repeat(64)}]}));
  await assert.rejects(backupProject(source,join(root,'incomplete')),/Missing retained blob/);
  live.exec("DELETE FROM project_components WHERE content LIKE '%ffffffff%'");
  const absentDigest='e'.repeat(64);
  const references=[
    ['release-manifest','records',{releases:[{manifestSha256:absentDigest,artifacts:[{sha256:digest}]}]}],
    ['release-drawing','records',{releases:[{manifestSha256:digest,artifacts:[{sha256:absentDigest}]}]}],
    ['native-mesh','model',{meshes:[{assetRevision:absentDigest}]}],
    ['furniture-revision','design',{instances:[{assetRevision:'sha256:'+absentDigest}]}],
    ['history-index','importProvenance',{historyIndex:{sha256:absentDigest}}],
  ];
  for(const [label,kind,reference] of references) {
    const row=bad.run('fixture',kind,JSON.stringify(reference));
    await assert.rejects(backupProject(source,join(root,label)),/Missing retained blob/);
    live.prepare('DELETE FROM project_components WHERE rowid=?').run(row.lastInsertRowid);
  }
  await writeFile(join(target,'blobs',generation),'corrupt');
  await assert.rejects(verifyProjectBackup(target),/differs/);
  await assert.rejects(backupProject(source,target),/already exists/);
  await rm(join(source,'blobs',generation));
  const failed=join(root,'failed');
  await assert.rejects(backupProject(source,failed),{code:'ENOENT'});
  await assert.rejects(access(failed),{code:'ENOENT'});
});


test('restoring a pre-submission checkpoint preserves the later permit and artifact through portable backup',async t=>{
  const root=await mkdtemp(join(tmpdir(),'permit-checkpoint-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const live=join(root,'live'), saved=join(root,'backup'), recovered=join(root,'recovered');
  await mkdir(join(live,'blobs'),{recursive:true});
  const bytes=Buffer.from('frozen submission drawings'), sha256=createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(live,'blobs',sha256),bytes);
  const open=directory=>{
    const db=new DatabaseSync(join(directory,'project.sqlite'));
    const store=createProjectStore({projectId:'house',sql:{exec:(query,...args)=>db.prepare(query).all(...args)},transaction(fn){
      db.exec('BEGIN IMMEDIATE');
      try {const value=fn();db.exec('COMMIT');return value;}
      catch(error){db.exec('ROLLBACK');throw error;}
    }});
    return {db,store};
  };
  const {db,store}=open(live);
  const actor='project-editor', branch='main', commit='a'.repeat(40);
  let baseline,checkpoint,submission,restored;
  try {
    db.exec('CREATE TABLE project_retained_blobs(project TEXT,sha256 TEXT,mime_type TEXT,byte_length INTEGER,PRIMARY KEY(project,sha256))');
    db.prepare('INSERT INTO project_retained_blobs VALUES(?,?,?,?)').run('house',sha256,'text/plain',bytes.length);
    baseline=store.initializeProject({actor,operationId:'setup',state:{repository:{commit},viewer:{},boards:{},records:{},
      design:{schemaVersion:1,geometryRevision:commit,instances:[]}}}).revisionId;
    checkpoint=store.createCheckpoint({actor,operationId:'milestone',name:'Before submission',revisionId:baseline});
    const state=store.getRevision(baseline).state;
    state.records.permits=[{id:'application',frozenRelease:{revisionId:baseline,artifacts:[{sha256}]}}];
    submission=store.commit({actor,branch,operationId:'freeze',expectedHeadRevisionId:baseline,state}).revisionId;
    restored=store.revert({actor,branch,operationId:'restore',expectedHeadRevisionId:submission,revisionId:checkpoint.revisionId}).revisionId;
  } finally {db.close();}
  await backupProject(live,saved);
  await restoreProject(saved,recovered);
  const copy=open(recovered);
  try {
    assert.equal(copy.store.getCheckpoint(checkpoint.id).revisionId,baseline);
    assert.deepEqual(copy.store.getRevision(restored).state,copy.store.getRevision(baseline).state);
    const history=copy.store.history({head:copy.store.listBranches()[0].headRevisionId});
    const original=history.revisions.find(row=>row.id===submission);
    assert(original);
    const permit=copy.store.getRevision(original.id).state.records.permits[0];
    const [file]=permit.frozenRelease.artifacts;
    assert.equal(permit.frozenRelease.revisionId,baseline);
    assert.equal(file.sha256,sha256);
    assert.deepEqual(await readFile(join(recovered,'blobs',file.sha256)),bytes);
  } finally {copy.db.close();}
});

test('backup retains the initial Git seed before a working copy exists and checks migration baselines',async t=>{
  const root=await mkdtemp(join(tmpdir(),'seed-backup-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const live=join(root,'live'),backup=join(root,'backup'),restored=join(root,'restored');
  await mkdir(join(live,'blobs'),{recursive:true});
  const repo=join(live,'source.git');
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','user.name=Fixture','-c','user.email=fixture@example.org',...args],{encoding:'utf8',input:''}).trim();
  git('init','--bare','-b','main',repo);
  const tree=git('--git-dir',repo,'mktree');
  const seed=git('--git-dir',repo,'commit-tree',tree,'-m','seed');
  git('--git-dir',repo,'update-ref','refs/heads/main',seed);
  const db=new DatabaseSync(join(live,'project.sqlite'));
  t.after(()=>db.close());
  db.exec(`CREATE TABLE project_branches(project,name,head);
    CREATE TABLE project_retained_blobs(project,sha256,byte_length,mime_type);
    CREATE TABLE source_seeds(project,repository,commit_id);
    CREATE TABLE source_migration_bindings(project,revision,document);`);
  db.prepare('INSERT INTO source_seeds VALUES(?,?,?)').run('atrium','archive',seed);
  const manifest=await backupProject(live,backup);
  assert.equal(manifest.source?.head,seed);
  assert.deepEqual(await verifyProjectBackup(backup),manifest);
  assert.deepEqual(await restoreProject(backup,restored),manifest);
  assert.equal(git('--git-dir',join(restored,'source.git'),'rev-parse','HEAD'),seed);
  db.prepare('INSERT INTO source_migration_bindings VALUES(?,?,?)').run('atrium','native',JSON.stringify({baselineCommit:'e'.repeat(40)}));
  await assert.rejects(backupProject(live,join(root,'incomplete')),/commit/);
  const absent='a'.repeat(64);
  for (const binding of [{presentationAssets:{original:absent}},{roomScopes:{loft:{floors:{oak:{sha256:absent}}}}}]) {
    db.prepare('UPDATE source_migration_bindings SET document=?').run(JSON.stringify({...binding,baselineCommit:seed}));
    await assert.rejects(backupProject(live,join(root,'missing-asset')),/Missing retained blob/);
  }
});

test('a structurally intact database still needs project-scoped revision and component references',async t=>{
  const root=await mkdtemp(join(tmpdir(),'history-backup-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const live=join(root,'live');
  await mkdir(join(live,'blobs'),{recursive:true});
  const db=new DatabaseSync(join(live,'project.sqlite'));
  t.after(()=>db.close());
  const store=createProjectStore({projectId:'cedar',sql:{exec:(query,...args)=>db.prepare(query).all(...args)},transaction:fn=>fn()});
  db.exec('CREATE TABLE project_retained_blobs(project,sha256,byte_length,mime_type)');
  const actor='editor',commit='b'.repeat(40);
  const {revisionId}=store.initializeProject({actor,operationId:'init',state:{repository:{commit},viewer:{},boards:{},
    design:{schemaVersion:1,geometryRevision:commit,instances:[]}}});
  store.createCheckpoint({actor,operationId:'save',revisionId,name:'Original'});
  // An ordinary repository pointer still works without a local Git checkout.
  for(const [name,statement] of [
    ['migration', "CREATE TABLE source_migration_bindings(project,revision,document); INSERT INTO source_migration_bindings VALUES('cedar','missing','{}')"],
    ['draft', "CREATE TABLE source_drafts(project,id,version,base); CREATE TABLE source_versions(project,draft,version,document); INSERT INTO source_drafts SELECT project,'draft',1,head FROM project_branches"],
    ['branch',"UPDATE project_branches SET head='missing'"],
    ['parent',"UPDATE project_revisions SET document=json_set(document,'$.parentRevisionIds',json_array('missing'))"],
    ['checkpoint',"UPDATE project_checkpoints SET document=json_set(document,'$.revisionId','missing')"],
    ['component',"UPDATE project_components SET project='other' WHERE kind='design'"]
  ]) {
    const saved=join(root,'backup-'+name);
    const manifest=await backupProject(live,saved);
    assert.equal(manifest.source,undefined);
    const copy=new DatabaseSync(join(saved,'project.sqlite'));
    copy.exec(statement);
    copy.close();
    // Simulate a v1 backup written before logical reference checks.
    const bytes=await readFile(join(saved,'project.sqlite'));
    const database={sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length};
    await writeFile(join(saved,'backup.json'),JSON.stringify({...manifest,database}));
    await assert.rejects(verifyProjectBackup(saved),/missing (revision|component|version)/i);
    const target=join(root,name);
    await assert.rejects(restoreProject(saved,target),/missing (revision|component|version)/i);
    await assert.rejects(access(target),{code:'ENOENT'});
  }
});

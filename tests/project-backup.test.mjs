import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,rm,writeFile,access} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {backupProject,verifyProjectBackup,restoreProject} from '../server/project-backup.mjs';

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

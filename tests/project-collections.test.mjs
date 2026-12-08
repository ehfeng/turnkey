import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {access,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {collections} from '../bin/collections.mjs';
import {directoryCollectionStore} from '../server/project-collections.mjs';
import {backupProject,restoreProject,verifyProjectBackup} from '../server/project-backup.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function specimen(t) {
  const root=await mkdtemp(join(tmpdir(),'turnkey-collections-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const live=join(root,'live');
  const store=directoryCollectionStore(live);
  const project='row-house';
  const key=(kind,id)=>'turnkey-projects/'+project+'/'+kind+'/files/'+id;
  async function put(kind,data) {
    const bytes=Buffer.from(typeof data==='string'?data:JSON.stringify(data));
    const sha256=hash(bytes);await store.put(key(kind,sha256),bytes);
    return {sha256,byteLength:bytes.length};
  }
  const file=await put('review',{title:'A courtyard'});
  const review=await put('review',{schemaVersion:1,files:{'review.json':file}});
  const note='Surveyed stair',directory=JSON.stringify([['site.txt','file',hash(note)]]);
  const pack=await put('materials',directory+note);
  const objects={
    [hash(directory)]:{pack:pack.sha256,offset:0,byteLength:directory.length},
    [hash(note)]:{pack:pack.sha256,offset:directory.length,byteLength:note.length},
  };
  const description={schemaVersion:1,defaultRevision:'design',revisions:{design:{tree:hash(directory)}},objects};
  const materials=await put('materials',description);
  return {root,live,store,project,review,materials,pack,description,key,put};
}
test('normal backup, verification and restore cover every historical project collection',async t=>{
  const {root,live,store,project,review,materials,pack,key}=await specimen(t);
  await mkdir(join(live,'blobs'));
  const db=new DatabaseSync(join(live,'project.sqlite'));
  db.exec('CREATE TABLE project_branches(project TEXT); CREATE TABLE project_retained_blobs(project TEXT,sha256 TEXT,mime_type TEXT,byte_length INTEGER); CREATE TABLE project_components(project TEXT,kind TEXT,content TEXT);');
  db.prepare('INSERT INTO project_branches VALUES (?)').run(project);
  for(const [id,kind,doc] of [['turnkey:house-review','review',review],['turnkey:project-materials','materials',materials]]){
    await writeFile(join(live,'blobs',doc.sha256),await store.get(key(kind,doc.sha256)));
    db.prepare('INSERT INTO project_retained_blobs VALUES(?,?,?,?)').run(project,doc.sha256,'application/json',doc.byteLength);
    db.prepare('INSERT INTO project_components VALUES(?,?,?)').run(project,'records',JSON.stringify({evidence:[{id,sha256:doc.sha256}]}));
  }
  db.close();
  const saved=join(root,'backup'),restored=join(root,'restore');
  const result=await backupProject(live,saved);
  assert.deepEqual(result.collections,{inventories:2,objects:4,bytes:review.byteLength+materials.byteLength+pack.byteLength+Buffer.byteLength('{"title":"A courtyard"}')});
  await verifyProjectBackup(saved);await restoreProject(saved,restored);
  const path=key('materials',pack.sha256);
  assert.deepEqual(await readFile(join(restored,path)),await store.get(path));
  await writeFile(join(saved,path),'damaged');await assert.rejects(verifyProjectBackup(saved),/digest differs/);
  await rm(join(live,path));await assert.rejects(backupProject(live,join(root,'failed')),/Missing project collection/);
  await assert.rejects(access(join(root,'failed')),{code:'ENOENT'});
});
test('standalone collections round-trip into an empty store and reject invalid member ranges',async t=>{
  const {root,live,store,project,review,materials,pack,description,key,put}=await specimen(t);
  const dir=join(root,'export'),second=join(root,'restored');
  const args=['--directory',dir];
  const saved=await collections(['export',...args,'--project-id',project,'--review',review.sha256,'--materials',materials.sha256,'--store',live]);
  assert.deepEqual(await collections(['verify',...args]),saved);
  await collections(['restore',...args,'--store',second]);await collections(['restore',...args,'--store',second]);
  const path=key('materials',pack.sha256);
  assert.deepEqual(await readFile(join(second,path)),await store.get(path));
  await writeFile(join(second,path),'existing');
  await assert.rejects(collections(['restore',...args,'--store',second]),/digest differs/);
  assert.equal(await readFile(join(second,path),'utf8'),'existing');
  const member=Object.values(description.objects)[0];member.offset++;
  const bad=await put('materials',description);
  await assert.rejects(collections(['export','--directory',join(root,'bad'),'--project-id',project,'--materials',bad.sha256,'--store',live]),/indexed range/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,rm,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createProjectStore} from '../server/project-store.mjs';
import {startLocalProject} from '../server/local-project.mjs';
import {worktree} from '../bin/worktree.mjs';

test('sparse filesystem worktree publishes annotated source and preserves unfetched files',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'turnkey-worktree-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',args,{cwd:dir,stdio:'pipe'});
  git('init','-b','main');
  const path='rooms/alcove/model/build.mjs';
  await mkdir(join(dir,'rooms/alcove/model'),{recursive:true});
  const code='export function buildRoom({THREE}) {return new THREE.Mesh(new THREE.BoxGeometry(1,2,3),new THREE.MeshStandardMaterial());}\n';
  await writeFile(join(dir,path),code);await writeFile(join(dir,'notes.txt'),'retain me');
  git('add','rooms','notes.txt');git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-m','Fixture');
  const data=join(dir,'data');await mkdir(data);
  git('clone','--bare','.',join(data,'source.git'));
  const db=new DatabaseSync(join(data,'project.sqlite'));
  const sql={exec:(s,...args)=>db.prepare(s).all(...args)};
  const store=createProjectStore({projectId:'studio',sql,transaction:fn=>fn(),validateState:()=>true});
  store.initializeProject({branch:'main',operationId:'init',actor:{id:'owner'},state:{
    source:{repositoryId:'opaque-hosted-repository',commit:git('rev-parse','HEAD').toString().trim()},
    model:{schemaVersion:1,levels:[{id:'loft',name:'Loft',elevationMm:0}],rooms:[{id:'alcove',name:'Alcove',levelId:'loft',polygonMm:[[0,0],[3000,0],[3000,3000]]}],walls:[],openings:[]},boards:{},viewer:{schemaVersion:1},design:{schemaVersion:1,geometryRevision:'loft',instances:[]}
  }});db.close();
  const app=await startLocalProject({directory:data,projectId:'studio',port:0});t.after(()=>app.close());
  const dest=join(dir,'work'),args=['--directory',dest];
  const opening=await worktree(['open',...args,'--endpoint',app.url+'/mcp','--project-id','studio','--path',path]);
  assert.equal(await readFile(join(dest,path),'utf8'),code);
  await assert.rejects(readFile(join(dest,'notes.txt')),{code:'ENOENT'});
  await writeFile(join(dest,path),code.replace('1,2,3','2,2,3'));
  const review=await worktree(['review',...args]);
  const annotation=join(dir,'intent.json');
  await writeFile(annotation,JSON.stringify({intent:'Make the alcove sculpture wider',summaries:[
    ...review.roomIds.map(roomId=>({roomId,text:'Widened the sculpture.'})),
    ...(review.shared?[{roomId:null,text:'Attached the authored source snapshot.'}]:[])
  ]}));
  const commit=await worktree(['commit',...args,'--annotation',annotation]);
  assert.notEqual(commit.revisionId,opening.baseRevisionId);
  assert.equal(git('--git-dir',join(data,'source.git'),'show',commit.sourceCommit+':notes.txt').toString(),'retain me');
  assert.deepEqual(await worktree(['commit',...args,'--annotation',annotation]),commit);
  await writeFile(join(dest,path),code.replace('1,2,3','3,2,3'));
  const second=await worktree(['review',...args]);
  assert.deepEqual(second.roomIds,['alcove']);
  await writeFile(annotation,JSON.stringify({intent:'Try a second width',summaries:[{roomId:'alcove',text:'Widened the sculpture again.'}]}));
  assert.notEqual((await worktree(['commit',...args,'--annotation',annotation])).revisionId,commit.revisionId);
});

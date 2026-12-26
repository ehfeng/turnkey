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
  const code='export const turnkeyIncremental="geometry-v1"; export function buildRoom({THREE}) {return new THREE.Mesh(new THREE.BoxGeometry(1,2,3),new THREE.MeshStandardMaterial());}\n';
  await mkdir(join(dir,'rooms/foyer/model'),{recursive:true});
  await writeFile(join(dir,'rooms/foyer/model/build.mjs'),code);
  await writeFile(join(dir,path),code);await writeFile(join(dir,'notes.txt'),'retain me');
  git('add','rooms','notes.txt');git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-m','Fixture');
  const data=join(dir,'data');await mkdir(data);
  git('clone','--bare','.',join(data,'source.git'));
  const db=new DatabaseSync(join(data,'project.sqlite'));
  const sql={exec:(s,...args)=>db.prepare(s).all(...args)};
  const store=createProjectStore({projectId:'studio',sql,transaction:fn=>fn(),validateState:()=>true});
  store.initializeProject({branch:'main',operationId:'init',actor:{id:'owner'},state:{
    source:{repositoryId:'opaque-hosted-repository',commit:git('rev-parse','HEAD').toString().trim()},
    model:{schemaVersion:1,levels:[{id:'loft',name:'Loft',elevationMm:0}],rooms:[
      {id:'foyer',name:'Foyer',levelId:'loft',polygonMm:[[4000,0],[7000,0],[7000,3000]]},
      {id:'alcove',name:'Alcove',levelId:'loft',polygonMm:[[0,0],[3000,0],[3000,3000]]}],walls:[],openings:[]},boards:{},viewer:{schemaVersion:1},design:{schemaVersion:1,geometryRevision:'loft',instances:[]}
  }});db.close();
  const app=await startLocalProject({directory:data,projectId:'studio',port:0});t.after(()=>app.close());
  const listing=await fetch(app.url+'/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
  const {tools}=(await listing.json()).result;
  const schema=tools.find(tool=>tool.name==='preview_working_copy').inputSchema;
  assert.equal(schema.properties.view.properties.backgroundValidation.type,'boolean');
  assert.equal(schema.properties.view.properties.reuseHouseScene.type,'boolean');
  const dest=join(dir,'work'),args=['--directory',dest];
  const opening=await worktree(['open',...args,'--endpoint',app.url+'/mcp','--project-id','studio','--path',path]);
  assert.equal(await readFile(join(dest,path),'utf8'),code);
  await assert.rejects(readFile(join(dest,'notes.txt')),{code:'ENOENT'});
  await writeFile(join(dest,path),code.replace('1,2,3','2,2,3'));
  const draft=await worktree(['preview','--fast',...args]);
  assert.equal(draft.status,'ready',JSON.stringify(draft.diagnostics));
  assert.equal(draft.validation.status,'pending');
  assert.equal(draft.profile.incremental.rebuilt,2);
  assert.equal(draft.profile.completedStagesMs['Validate placements'],undefined);
  assert.match(await (await fetch(draft.viewerUrl)).text(),/Draft · Unvalidated/);
  const review=await worktree(['review',...args]);
  assert.notEqual(review.outputId,draft.outputId);
  assert.ok(review.profile.completedStagesMs['Validate placements']>=0);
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
  assert.equal(second.profile.incremental.reused,1);
  assert.equal(second.profile.incremental.rebuilt,1);
  if(process.env.PLAYWRIGHT_MODULE) {
    const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
    const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,
      args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
    t.after(()=>browser.close());
    const page=await browser.newPage();
    async function display(url) {
      await page.goto(url);
      await page.locator('#status').waitFor({state:'hidden',timeout:10000});
      return page.evaluate(()=>performance.getEntriesByType('resource')
        .filter(r=>new URL(r.name).pathname.startsWith('/geometry/')).map(r=>r.transferSize).sort((a,b)=>a-b));
    }
    const cold=await display(draft.viewerUrl);
    assert.equal(cold.length,2);
    assert.ok(cold.every(bytes=>bytes>300));
    assert.equal(await page.locator('.draft-label').textContent(),'Draft · Unvalidated');
    const warm=await display(second.viewerUrl);
    assert.equal(warm.length,2);
    assert.equal(warm[0],300,'only the revalidation headers transfer for the unchanged mesh');
    assert.ok(warm[1]>300);
    assert.equal(await page.locator('.draft-label').count(),0);
  }
  await writeFile(annotation,JSON.stringify({intent:'Try a second width',summaries:[{roomId:'alcove',text:'Widened the sculpture again.'}]}));
  assert.notEqual((await worktree(['commit',...args,'--annotation',annotation])).revisionId,commit.revisionId);
});

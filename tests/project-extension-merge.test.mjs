import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createProjectStore} from '../server/project-store.mjs';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {normalizeProjectState} from '../shared/project.mjs';
import {mergeProjectStates, diffProjectStates} from '../shared/project-merge.mjs';
import {projectChangeGroups} from '../shared/project-change-groups.mjs';
import {applyProjectPatch} from '../shared/project-patch.mjs';
import {createBranchSession} from '../preview/branch-session.mjs';

const lighting = 'test.lighting', wiring = 'test.wiring';
const path = '/extensions/'+lighting;
const entry = (data,schemaVersion=1,dependsOn=[]) => ({schemaVersion,dependsOn,data});
const lights = entry({name:'reading',roomId:'private',modes:[{id:'x',value:1},{id:'x',value:2}]});
const cables = entry({length:40});
function project(extensions) {
  return normalizeProjectState({
    model:{schemaVersion:1,levels:[{id:'landing',name:'Landing',elevationMm:0}],
      rooms:[{id:'library',name:'Library',levelId:'landing',polygonMm:[[0,0],[5000,0],[5000,4000],[0,4000]]}],
      walls:[],openings:[]},
    design:{schemaVersion:1,geometryRevision:'plan',instances:[]},
    boards:{schemaVersion:1,floorPlans:[],pins:[],memberships:[]},viewer:{},
    ...(extensions===undefined ? {} : {extensions}),
  });
}

test('independent namespaces merge even on the first addition or removal of the last entry', () => {
  const a=project({[lighting]:lights}), b=project({[wiring]:cables});
  const both=project({[lighting]:lights,[wiring]:cables});
  for (const empty of [project(),project({})]) {
    assert.deepEqual(mergeProjectStates(empty,a,b),{candidate:both,conflicts:[]});
    assert.deepEqual(mergeProjectStates(a,empty,both),{candidate:b,conflicts:[]});
    assert.deepEqual(mergeProjectStates(a,both,empty),{candidate:b,conflicts:[]});
    assert.deepEqual(mergeProjectStates(empty,a,a),{candidate:a,conflicts:[]});
  }
  const nextLights=entry({name:'task'},2), nextCables=entry({length:45});
  const target=project({[lighting]:nextLights,[wiring]:cables});
  const source=project({[lighting]:lights,[wiring]:nextCables});
  assert.deepEqual(mergeProjectStates(both,target,source),{
    candidate:project({[lighting]:nextLights,[wiring]:nextCables}),conflicts:[],
  });
  assert.deepEqual(mergeProjectStates(both,a,b),{candidate:project(),conflicts:[]});
});

test('SQLite patches replay concurrent first additions and disjoint last deletions from stale peers', t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const definition={schemaVersion:1,dependsOn:[],validate:()=>true};
  const store=createProjectStore({projectId:'reading-room',...nodeDesignStorage(db),
    projectExtensions:{[lighting]:definition,[wiring]:definition}});
  const branch='main',actor={id:'editor'};
  store.initializeProject({branch,actor,operationId:'seed',state:project()});
  const snapshot=store.branchSnapshot({branch});
  const edit=(baseRevisionId,namespace,data)=>store.applyEdits({branch,actor,operationId:(data?'add-':'remove-')+namespace,
    baseRevisionId,edits:[{namespace,schemaVersion:1,...(data?{type:'set_extension',data}:{type:'remove_extension'})}]});
  edit(snapshot.revisionId,lighting,lights.data);
  const both=edit(snapshot.revisionId,wiring,cables.data);
  assert.deepEqual(store.getRevision(both.revisionId).state.extensions,{[lighting]:lights,[wiring]:cables});
  edit(both.revisionId,lighting);
  edit(both.revisionId,wiring);
  const {changes}=store.branchChanges({branch,cursor:snapshot.cursor,includePatch:true});
  assert.equal(changes.length,4);
  let state=snapshot.revision.state;
  for (const {patch,revisionId} of changes) {
    state=applyProjectPatch(state,patch.changes);
    assert.deepEqual(state,store.getRevision(revisionId).state);
  }
  assert.deepEqual(state,snapshot.revision.state);
});

test('a collision selects a whole branch envelope, never fields or individual IDs', () => {
  const initial=project({[lighting]:lights});
  const edit=project({[lighting]:entry({...lights.data,name:'sconce'})});
  const rows=project({[lighting]:entry({...lights.data,modes:[{id:'x',value:3}]})});
  for (const [base,target,source,kind] of [
    [project(),initial,edit,'add/add'],
    [initial,edit,rows,'value'],
    [initial,edit,project({[lighting]:entry(lights.data,2)}),'value'],
    [initial,project({[lighting]:entry(lights.data,1,['viewer'])}),edit,'value'],
    [initial,project(),edit,'edit/delete'],
    [initial,edit,project({}),'edit/delete'],
  ]) {
    const {candidate,conflicts}=mergeProjectStates(base,target,source);
    assert.deepEqual(candidate,target);
    assert.deepEqual(conflicts.map(c=>[c.path,c.kind,c.choices]),[[path,kind,['target','source']]]);
    for (const [choice,expected] of [['target',target],['source',source]]) {
      assert.deepEqual(mergeProjectStates(base,target,source,{[path]:{choice}}),{candidate:expected,conflicts:[]});
    }
    for (const resolution of [{choice:'value',value:cables},{choice:'target',value:cables},{choice:'base'},{choice:'delete'}]) {
      assert.throws(()=>mergeProjectStates(base,target,source,{[path]:resolution}),{code:'invalid_resolution'});
    }
  }
});

test('patches preserve empty maps, absent maps and opaque duplicate IDs across JSON transport', () => {
  const states=[project(),project({}),project({[lighting]:lights}),project({[lighting]:entry(lights.data,2),[wiring]:cables})];
  for (const before of states) for (const after of states) {
    const changes=JSON.parse(JSON.stringify(diffProjectStates(before,after)));
    assert.ok(changes.every(c=>['/extensions',path,'/extensions/'+wiring].includes(c.path)));
    assert.deepEqual(applyProjectPatch(before,changes),after);
  }
  const groups=projectChangeGroups(states[0],states[2],diffProjectStates(states[0],states[2]));
  assert.deepEqual(groups.map(g=>[g.path,g.summary,g.roomIds]),[[path,'Added extension test.lighting',[]]]);
  const changes=diffProjectStates(states[2],states[3]);
  assert.deepEqual(changes[0],{path,before:lights,after:entry(lights.data,2),present:{before:true,after:true}});
});

test('a patch must check the complete previous envelope and supply valid JSON and metadata', () => {
  const before=project({[lighting]:lights}), after=project({[lighting]:entry({name:'task'})});
  const [change]=diffProjectStates(before,after);
  const stale=project({[lighting]:entry(lights.data,2)});
  for (const bad of [
    {...change,path:path+'/data/name',before:'reading',after:'task'},
    {...change,path:path+'/schemaVersion',before:1,after:2},
    {...change,path:'/extensions',before:before.extensions,after:after.extensions},
    {...change,after:entry({value:Infinity})},
    {...change,after:entry({},0)},
    {...change,after:{data:{}}},
  ]) assert.throws(()=>applyProjectPatch(before,[bad]));
  assert.throws(()=>applyProjectPatch(stale,[change]),/does not apply/);
  assert.deepEqual(before,project({[lighting]:lights}));
});

test('a stale extension version causes branch sync to fetch the exact revision', async () => {
  const projectId='reading-room',branch='main',revision={projectId,id:'next'};
  const cached={projectId,id:'prev',state:project({[lighting]:entry(lights.data,2)})};
  const next=project({[lighting]:entry({name:'work'})});
  const changes=diffProjectStates(project({[lighting]:lights}),next);
  let recovered=false;
  const session=createBranchSession({projectId,branch,editorId:'designer',baseUrl:'https://test.example/',WebSocket:null,
    storage:{getItem:key=>key.endsWith(':snapshot') ? JSON.stringify({revision:cached,cursor:'c1'}) : null,setItem() {}},
    fetch:async url=>{
      if (new URL(url).pathname.endsWith('/changes')) return Response.json({projectId,branch,nextCursor:'c2',
        changes:[{previousRevisionId:cached.id,revisionId:revision.id,patch:{revision,changes}}]});
      assert.equal(new URL(url).pathname,'/api/projects/reading-room/revisions/next');
      recovered=true;
      return Response.json({...revision,state:next});
    },
  });
  try {
    await session.refresh();
    assert.ok(recovered);
    assert.deepEqual(session.state().revision,{...revision,state:next});
  } finally { session.stop(); }
});

test('the workspace offers only supported branch choices and still offers base for core conflicts',
  {skip:!process.env.PLAYWRIGHT_MODULE}, async t=>{
    const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
    const {startLocalProject}=await import('../server/local-project.mjs');
    const directory=await mkdtemp(join(tmpdir(),'turnkey-extension-merge-')),projectId='reading-room';
    t.after(()=>rm(directory,{recursive:true,force:true}));
    const db=new DatabaseSync(join(directory,'project.sqlite'));
    try {
      const store=createProjectStore({projectId,...nodeDesignStorage(db)});
      const revisions=['base','target','source'].map(id=>({
        id,parentRevisionIds:id==='base'?[]:['base'],createdAt:'2026-01-01T00:00:00Z',actor:null,completeness:'complete',
        state:{...project({[lighting]:entry({label:id})}),viewer:{label:id}},
      }));
      store.importHistory({operationId:'seed',actor:{id:'importer'},revisions,
        branches:[{name:'main',headRevisionId:'target'},{name:'option',headRevisionId:'source'}]});
    } finally { db.close(); }
    const app=await startLocalProject({directory,projectId,port:0});
    t.after(()=>app.close());
    const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
      args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
    t.after(()=>browser.close());
    const page=await browser.newPage();
    await page.goto(app.url+'/design.html?projectId='+projectId+'&branch=main&pane=versions');
    await page.locator('#merge select').selectOption('option');
    await page.locator('#merge button').click();
    const extension=page.locator('select[data-conflict="'+path+'"]');
    const core=page.locator('select[data-conflict="/viewer/label"]');
    await extension.waitFor();
    const values=select=>select.locator('option').evaluateAll(options=>options.map(option=>option.value));
    assert.deepEqual(await values(extension),['','source','target']);
    assert.deepEqual(await values(core),['','source','target','base']);
    await extension.press('t');
    await extension.press('Tab');
    await page.keyboard.press('b');
    assert.equal(await extension.inputValue(),'target');
    assert.equal(await core.inputValue(),'base');
    await page.locator('#resolve').press('Enter');
    await page.locator('#publish:enabled').waitFor();
  });

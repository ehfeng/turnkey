import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createProjectAppCoordinator} from '../server/project-app-coordinator.mjs';
import {fetchProject} from '../hosted/worker.mjs';

function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const sql={exec(query,...args){return db.prepare(query).all(...args);}};
  const id={name:'atrium',equals(other){return other.name===this.name;}};
  const ctx={id,storage:{sql,transactionSync:fn=>fn()}};
  const env={SOURCE_PROJECT_ID:'atrium',PUBLIC_BRANCHES:['main'],PROJECT_ASSETS:{},PROJECTS:{idFromName:name=>({...id,name})}};
  const Type=createProjectAppCoordinator(class {},{authorize:()=>null});
  const coordinator=new Type(ctx,env);
  env.PROJECTS.get=()=>coordinator;
  assert.equal(coordinator.browserSelection({branch:'main'}),null);
  const ids=['base','published','private'];
  for(const [n,revision] of ids.entries()) {
    const record={id:revision,projectId:'atrium',parentRevisionIds:n?['base']:[],components:{source:'c'+n}};
    sql.exec('INSERT INTO project_components VALUES(?,?,?,?)','atrium','c'+n,'source',JSON.stringify({build:{outputId:String(n+1).repeat(64)}}));
    sql.exec('INSERT INTO project_revisions(project,id,document) VALUES(?,?,?)','atrium',revision,JSON.stringify(record));
  }
  sql.exec('INSERT INTO project_branches VALUES(?,?,?)','atrium','main','published');
  sql.exec('INSERT INTO project_branches VALUES(?,?,?)','atrium','proposal','private');
  return {env,coordinator};
}

test('app coordinator selects branch ancestry in the project store and renders a synthetic published project',async t=>{
  const {env,coordinator}=fixture(t);
  assert.equal(coordinator.browserSelection({branch:'main'}).revisionId,'published');
  assert.equal(coordinator.browserSelection({branch:'main',revision:'base'}).outputId,'1'.repeat(64));
  assert.equal(coordinator.browserSelection({branch:'main',revision:'private'}),null);
  assert.equal(coordinator.browserSelection({branch:'proposal'}),null);
  assert.equal(coordinator.browserSelection({branch:'proposal'},false).revisionId,'private');
  assert.equal(coordinator.publicBrowserOutput('1'.repeat(64)),true);
  assert.equal(coordinator.publicBrowserOutput('3'.repeat(64)),false);
  const read=await coordinator.productionBrowserRead('/api/projects/atrium/revisions/published');
  assert.equal(read.status,200);
  assert.equal((await read.json()).state.source.build.outputId,'2'.repeat(64));
  const page=await fetchProject(new Request('https://atrium.example/?revision=published'),{...env,PROJECT_ID:'atrium'});
  assert.equal(page.status,200);
  assert.match(await page.text(),/data-project-revision="published"/);
  env.PUBLIC_BRANCHES=[];
  assert.equal(coordinator.publicBrowserOutput('1'.repeat(64)),false);
});

test('the browser read grant belongs to the internally created request and allows only scoped reads',async t=>{
  const {coordinator}=fixture(t);
  for(const path of ['/api/projects/atrium/tools/commit_changes','/api/projects/other/revisions/published',
    '/api/projects/atrium/mcp','/api/projects/atrium/source-previews/'+'a'.repeat(64)+'/index.html'])
    assert.equal(coordinator.productionBrowserRead(path).status,404);
  const read=await coordinator.fetch(new Request('https://project.invalid/api/projects/atrium/revisions/published'));
  assert.equal(read.status,401);
});

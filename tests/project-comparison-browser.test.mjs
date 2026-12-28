import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createProjectStore } from '../server/project-store.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startLocalProject } from '../server/local-project.mjs';
import { checkUnbrandedHeader, checkTypography } from './fixtures/brand.mjs';

test('compare three pinned room options, inspect fork history, accept one and delete another', {skip:!process.env.PLAYWRIGHT_MODULE}, async t => {
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const directory = await mkdtemp(join(tmpdir(),'turnkey-comparison-'));
  t.after(() => rm(directory,{recursive:true,force:true}));
  const app = await startLocalProject({directory,projectId:'courtyard',port:0});
  t.after(() => app.close());
  const api = app.url + '/api/projects/courtyard';
  async function call(path, body) {
    const response = await fetch(api + path, body ? {method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,operationId:crypto.randomUUID()})} : undefined);
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  }
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');
  const asset = await (await fetch(api+'/assets',{method:'POST',body:png,headers:{'Content-Type':'image/png'}})).json();
  const room = {id:'reading',name:'Reading room',levelId:'raised',polygonMm:[[0,0],[4500,0],[4500,3300],[0,3300]]};
  const gallery = {id:'gallery',name:'Gallery',levelId:'raised',polygonMm:[[4500,0],[7800,0],[7800,3300],[4500,3300]]};
  const state = {viewer:{version:'fixture'},design:{schemaVersion:1,geometryRevision:'court-frame',instances:[]},
    model:{schemaVersion:1,levels:[{id:'raised',name:'Raised floor',elevationMm:0}],rooms:[room,gallery],walls:[{
      id:'side',roomIds:[gallery.id],startMm:[4500,3300],endMm:[7800,3300],thicknessMm:150,heightMm:2800},{
      id:'return',roomIds:[room.id],startMm:[0,0],endMm:[0,3300],thicknessMm:150,heightMm:2800},{
      id:'face',roomIds:[room.id],startMm:[0,3300],endMm:[4500,3300],thicknessMm:150,heightMm:2800}], openings:[]}};
  const base = await call('/setup',{branch:'main',state,floorPlan:{id:'drawing',assetId:asset.id,rooms:[room,gallery].map(({id,name},i)=>({id,name,polygon:[[i/2,0],[(i+1)/2,0],[(i+1)/2,1],[i/2,1]]}))}});
  const db=new DatabaseSync(join(directory,'project.sqlite'));
  try {
    const store=createProjectStore({projectId:'courtyard',sql:{exec:(query,...args)=>db.prepare(query).all(...args)},transaction:fn=>fn()});
    store.importHistory({actor:{id:'importer'},operationId:'history-only',revisions:[{id:'original-source',parentRevisionIds:[],
      createdAt:'2025-12-01T00:00:00Z',actor:null,completeness:'source-only',state:{repository:{commit:'a'.repeat(40)}}}],
      branches:[{name:'archived-source',headRevisionId:'original-source'}]});
  } finally {db.close();}
  const tips = {};
  for (const [name, width, wallId = 'face'] of [['oak',600],['ash',1200],['maple',1800],
      ['acceptance-one',800,'side'],['acceptance-two',1300,'side']]) {
    await call('/branches',{name,fromRevisionId:base.revisionId});
    const edited = await call('/edits',{branch:name,baseRevisionId:base.revisionId,message:name+' window',
      edits:[{type:'add_window',id:'pane',wallId,heightMm:1300,widthMm:width,sillMm:850,offsetMm:600}]});
    tips[name] = edited.revisionId;
  }
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:1280,height:850}});
  const errors=[]; page.on('pageerror',err=>errors.push(err.message));
  const latestMain = page.getByRole('link',{name:'Latest main'});
  const mainStatus = page.locator('header [role="status"]');
  await page.goto(app.url+'/design.html?projectId=courtyard&branch=main&room=reading');
  await checkUnbrandedHeader(page);
  await checkTypography(page,{'h1':'Barlow Semi Condensed', '.view-bar select':'Barlow'});
  await page.getByRole('button',{name:'Compare options'}).click();
  assert.equal(await latestMain.count(),0);
  const cards=page.locator('.comparison-card');
  await page.locator('.comparison-card canvas').nth(2).waitFor();
  const values=()=>cards.locator('select').evaluateAll(nodes=>nodes.map(node=>node.value));
  assert.deepEqual(await values(),['main','maple','ash']);
  await page.locator('#compare-room').selectOption('gallery');
  assert.deepEqual(await values(),['main','acceptance-two','acceptance-one']);
  await page.locator('#compare-room').selectOption('reading');
  const right=cards.last();
  await right.locator('select').selectOption('archived-source');
  await right.getByRole('link',{name:'Open revision original-sou'}).waitFor();
  assert.equal(await right.getByRole('button',{name:'Accept into main'}).count(),0);
  assert.match(await right.innerText(),/History only/);
  await right.locator('select').selectOption('ash');
  await page.locator('#compare-room').selectOption('');
  assert.deepEqual(await values(),['main','maple','ash'],'explicit choices survive a room change');
  await page.locator('#compare-room').selectOption('reading');
  await page.locator('.comparison-card canvas').nth(2).waitFor();
  const bounds=await Promise.all([0,1,2].map(n=>cards.nth(n).boundingBox()));
  assert.ok(bounds.every(b=>b.y===bounds[0].y));
  assert.ok((await page.locator('.comparison-card a').allTextContents()).every(s=>s.startsWith('Open revision ')));
  await page.getByRole('button',{name:'A/B comparison'}).click();
  const flip=page.locator('.tk-comparison-switch');
  const active=page.locator('.comparison-card:not([inert])');
  const firstCanvas=await active.locator('canvas').elementHandle();
  assert.equal(await flip.evaluate(node=>document.activeElement===node),true);
  await flip.locator('kbd').waitFor();
  assert.equal(await active.locator('select').inputValue(),'main');
  await flip.press('Space');
  assert.equal(await active.locator('select').inputValue(),'maple');
  await flip.locator('kbd').waitFor({state:'hidden'});
  await flip.hover();
  await page.getByRole('tooltip').filter({hasText:'Space'}).waitFor();
  await flip.press('Enter');
  assert.equal(await active.locator('select').inputValue(),'main');
  assert.ok(await firstCanvas.evaluate(node=>node.isConnected),'switching never rebuilds a view');
  await flip.click();
  await active.locator('select').selectOption('ash');
  assert.deepEqual(await values(),['main','ash','maple'],'the third option can be swapped into the pair');
  await active.locator('select').selectOption('maple');
  await active.locator('canvas').waitFor();
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText(text){window.pairURL=text;}}}));
  await page.getByRole('button',{name:'Copy comparison link'}).press('Space');
  assert.equal(await active.locator('select').inputValue(),'maple','Space on Copy leaves the active version alone');
  const link=new URL(await page.evaluate(()=>window.pairURL));
  assert.equal(link.searchParams.get('revision'),base.revisionId);
  assert.equal(link.searchParams.get('compareTo'),tips.maple);
  assert.equal(link.searchParams.get('side'),'b');
  assert.equal(link.searchParams.get('room'),'reading');
  assert.ok(JSON.parse(link.searchParams.get('camera')).zoom>0);
  await page.setViewportSize({width:390,height:844});
  await flip.click();
  assert.equal(await active.locator('select').inputValue(),'main');
  assert.equal(await page.locator('#comparison').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await page.getByRole('button',{name:'Side by side'}).click();
  await page.waitForFunction(()=>document.querySelectorAll('.comparison-card')[1].offsetTop > document.querySelector('.comparison-card').offsetTop);
  const closeComparison=page.getByRole('button',{name:'Close comparison'});
  const escapeHint=closeComparison.locator('kbd');
  await escapeHint.waitFor();
  const badge=await escapeHint.boundingBox();
  assert.ok(badge.y>=(await page.locator('#comparison').boundingBox()).y,'the floating key fits in the narrow dialog');
  await closeComparison.press('Escape');
  await page.locator('#comparison').waitFor({state:'hidden'});
  await checkUnbrandedHeader(page);
  await page.setViewportSize({width:1280,height:850});
  await page.getByRole('button',{name:'Compare options'}).click();
  await closeComparison.waitFor();
  assert.equal(await escapeHint.isVisible(),false);
  await closeComparison.hover();
  await page.getByRole('tooltip').filter({hasText:'Esc'}).waitFor();
  await cards.filter({has:page.getByRole('link',{name:'Open revision '+tips.ash.slice(0,12)})}).getByRole('button',{name:'Accept into main'}).click();
  const accept=page.getByRole('button',{name:'Accept and merge'});
  const summary=page.getByLabel('Decision summary');
  await accept.click();
  assert.equal(await page.locator('#related-decisions').isVisible(),false);
  assert.equal(await summary.evaluate(input=>input===document.activeElement),true);
  assert.equal((await call('/branches/main/snapshot')).revision.id,base.revisionId);
  await page.getByLabel('Project comment').fill('Keep the window aligned.');
  await page.getByRole('button',{name:'Post comment'}).click();
  await page.getByText('Keep the window aligned.').waitFor();
  await page.getByRole('button',{name:'Back to branch'}).click();
  await page.getByText('Open · ash → main',{exact:true}).click();
  await page.getByRole('button',{name:'Review proposal'}).click();
  await page.locator('#proposal-discussion').getByText('Keep the window aligned.').waitFor();
  await summary.fill('Use the wider window');
  await page.getByLabel('Rationale (optional)').fill('Improve daylight in the reading area.');
  await accept.press('Enter');
  await page.waitForURL('**/design.html?**branch=main**pane=versions**');
  const accepted=page.getByText('Accepted · Use the wider window',{exact:true});
  await accepted.click();
  await page.locator('#decision-history').getByText('Keep the window aligned.').waitFor();
  await page.getByText('Improve daylight in the reading area.').waitFor();
  const latest = (await call('/branches/main/snapshot')).revision;
  assert.deepEqual(latest.parentRevisionIds,[base.revisionId,tips.ash]);
  assert.equal(latest.state.model.openings[0].widthMm,1200);
  // Two decisions on the same alternative replace just one of its choices.
  async function declineOak(notes) {
    const plan=await call('/merge-plans',{sourceBranch:'oak',targetBranch:'main',
      expectedSourceHeadRevisionId:tips.oak,expectedTargetHeadRevisionId:latest.id});
    return call('/merge-plans/'+plan.id+'/decline',notes);
  }
  const previous=await declineOak({summary:'Keep the reading room layout',choices:[
    {summary:'Avoid a narrow window',objectIds:['pane'],rationale:'The desk needs daylight.'},
    {summary:'Leave room for books',objectIds:['face']},
  ]});
  await declineOak({summary:'Reserve wall space for a wardrobe',supersedesChoiceIds:[previous.choices[1].id]});
  await page.getByLabel('Source branch').selectOption('maple');
  await page.getByText('Add a title and description').click();
  await page.getByLabel('Proposal title').fill('Try the widest window');
  await page.getByLabel('Description',{exact:true}).fill('Measure the additional daylight.');
  await page.getByRole('button',{name:'Prepare proposal'}).click();
  await page.getByRole('heading',{name:'Try the widest window'}).waitFor();
  await page.getByText('Measure the additional daylight.').waitFor();
  const related=page.locator('#related-decisions');
  await related.getByRole('heading',{name:'Related decisions'}).waitFor();
  await related.getByText('Declined · Keep the reading room layout').waitFor();
  await related.getByText('The desk needs daylight.').waitFor();
  assert.equal(await related.getByText('Leave room for books').count(),0);
  await summary.fill('A larger opening is unnecessary');
  page.once('dialog',dialog=>dialog.accept());
  await page.getByRole('button',{name:'Decline proposal'}).click();
  await page.getByText('Declined · A larger opening is unnecessary',{exact:true}).click();
  const sourceLink = await page.getByRole('link',{name:'View source revision'}).getAttribute('href');
  assert.equal(new URL(sourceLink).searchParams.get('revision'),tips.maple);
  assert.equal((await call('/branches/main/snapshot')).revision.id,latest.id);
  assert.equal((await call('/branches/maple/snapshot')).revision.id,tips.maple);
  await page.getByRole('button',{name:'Compare options'}).click();
  page.once('dialog',dialog=>dialog.accept());
  await page.locator('#compare-room').selectOption('reading');
  await page.getByRole('button',{name:'Delete maple'}).click();
  await page.getByText('Deleted maple.',{exact:false}).waitFor();
  assert.equal((await call('/branches')).branches.length,6);
  // Neither saved revision is a branch head anymore.
  await page.goto(link.href);
  const openedB=active.getByRole('link',{name:'Open revision '+tips.maple.slice(0,12)});
  await openedB.waitFor();
  const individual=new URL(await openedB.getAttribute('href'));
  for (const key of ['compareTo','side','camera']) assert.ok(!individual.searchParams.has(key));
  assert.equal(await page.locator('#compare-room').inputValue(),'reading');
  assert.equal(await cards.count(),2);
  await page.keyboard.press('Space');
  await active.getByRole('link',{name:'Open revision '+base.revisionId.slice(0,12)}).waitFor();
  assert.equal(await active.getByRole('button').count(),0);
  link.searchParams.delete('side');
  link.searchParams.set('compareTo','missing');
  await page.goto(link.href);
  await page.locator('#comparison-status').filter({hasText:'B ·'}).waitFor();
  assert.equal(await page.getByRole('button',{name:'Copy comparison link'}).isDisabled(),true);
  await flip.click();
  assert.equal(await active.getByRole('link').count(),0,'never fall back to a newer branch head');
  await page.goto(app.url+'/design.html?projectId=courtyard&revision='+tips.maple+'&pane=versions');
  await page.getByRole('navigation',{name:'Branch tree'}).waitFor();
  assert.ok(await page.locator('#revision-neighbors a').first().getAttribute('href'));
  assert.equal((await call('/revisions/'+tips.maple)).state.model.openings[0].widthMm,1800);
  await page.locator('#room').selectOption('reading');
  await page.getByRole('button',{name:'Compare options'}).click();
  await cards.first().getByRole('link',{name:'Open revision '+tips.maple.slice(0,12)}).waitFor();
  assert.equal(await cards.first().getByRole('button').count(),0);
  assert.equal(await cards.getByRole('button',{name:/Accept into/}).count(),0);
  await page.getByRole('button',{name:'Close comparison'}).click();
  await latestMain.click();
  await page.waitForURL(app.url+'/design.html?projectId=courtyard&branch=main&room=reading');
  await page.locator('#workspace').waitFor();
  assert.equal(await latestMain.count(),0);
  assert.equal(await mainStatus.isVisible(),true);
  assert.equal(await mainStatus.innerText(),'✓ Latest main');
  assert.equal(await page.locator('#room').inputValue(),'reading');

  // The hosted bundle marks the same workspace as read-only and returns to the house viewer.
  await page.route('**/design.html?*',async route=>{
    const response = await route.fetch();
    const body = (await response.text()).replace('<head>','<head><meta name="turnkey-workspace-mode" content="read-only">');
    await route.fulfill({response,body});
  });
  await page.goto(app.url+'/design.html?projectId=courtyard&revision='+latest.id+'&pane=versions');
  await page.getByRole('navigation',{name:'Branch tree'}).waitFor();
  assert.equal(await latestMain.count(),0);
  assert.equal(await mainStatus.isVisible(),true);
  await accepted.waitFor();
  await page.getByText('Declined · Keep the reading room layout',{exact:true}).press('Enter');
  const choices=page.locator('#decision-history .decision-choices li');
  await choices.first().waitFor();
  assert.match(await choices.first().innerText(),/^Avoid a narrow window/);
  assert.match(await choices.last().innerText(),/^Replaced · Leave room for books/);
  assert.equal(await page.getByRole('button',{name:'Prepare proposal'}).count(),0);
  await call('/edits',{branch:'main',baseRevisionId:latest.id,message:'Second window',
    edits:[{type:'add_window',id:'second',wallId:'face',heightMm:800,widthMm:600,sillMm:1000,offsetMm:2600}]});
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await latestMain.waitFor();
  assert.equal(await mainStatus.isVisible(),false);
  assert.equal(await latestMain.getAttribute('href'),'/?projectId=courtyard&branch=main');
  await page.goto(app.url+'/design.html?projectId=courtyard&branch=oak&room=reading');
  await page.locator('#workspace').waitFor();
  assert.equal(await mainStatus.isVisible(),false);
  assert.equal(await latestMain.getAttribute('href'),'/?projectId=courtyard&branch=main&scope=room%2Freading');
  await page.locator('#room').selectOption('');
  assert.equal(await latestMain.getAttribute('href'),'/?projectId=courtyard&branch=main');
  // A workspace without a main branch can offer neither a status nor a shortcut.
  await page.route('**/api/projects/courtyard/branches',async route=>{
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({response,json:{...data,branches:data.branches.filter(row=>row.name!=='main'),defaultBranch:'oak'}});
  });
  await page.reload();
  await page.locator('#workspace').waitFor();
  assert.equal(await latestMain.count(),0);
  assert.equal(await mainStatus.isVisible(),false);
  assert.deepEqual(errors,[]);
});

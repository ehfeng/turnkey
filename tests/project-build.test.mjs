import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {projectViewerPlugin} from '../server/project-viewer-plugin.mjs';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { validateProject } from '../lib/validate.mjs';
import { parseCsv, parseFurniture } from '../lib/furniture.mjs';

const cli = fileURLToPath(new URL('../bin/turnkey.mjs', import.meta.url));
test('starter schedules work alone and with project-defined fields and validation', async t => {
  const project = await mkdtemp(join(tmpdir(), 'turnkey-schedules-'));
  t.after(() => rm(project, { force: true, recursive: true }));
  await promisify(execFile)('git', ['init', '--quiet', project]);
  const room = join(project, 'rooms', 'weaving-studio');
  await mkdir(room, { recursive: true });
  async function starter(kind) {
    const csv = await readFile(new URL('../templates/room/' + kind + '.csv', import.meta.url), 'utf8');
    await writeFile(join(room, kind + '.csv'), csv);
    return csv;
  }
  const furniture = await starter('furniture');
  const finishes = await starter('finishes');
  assert.deepEqual((await validateProject(project)).errors, []);

  const furniturePath = join(room, 'furniture.csv');
  const [header, shelf] = furniture.trimEnd().split('\n');
  const custom = 'supplier_id,' + header + '\nacme,' + shelf + '\n';
  await writeFile(furniturePath, custom);
  await writeFile(join(room, 'finishes.csv'), finishes.trimEnd() + ',trade\n');
  assert.equal(parseFurniture(custom)[0].supplier_id, 'acme');
  assert.deepEqual((await validateProject(project)).errors, []);

  const kinds = [];
  const report = await validateProject(project, {validateSchedule({kind, header, records}) {
    kinds.push(kind);
    if (kind === 'finishes') return [];
    assert.deepEqual({header, records}, parseCsv(custom));
    return ['supplier_id is unrecognized'];
  }});
  assert.deepEqual(kinds, ['furniture', 'finishes']);
  assert.deepEqual(report.errors, ['rooms/weaving-studio/furniture.csv: supplier_id is unrecognized']);
  await writeFile(furniturePath, header + ',item_id\n');
  assert.match((await validateProject(project)).errors[0], /unique, nonempty names/);
  await writeFile(furniturePath, header.split(',').filter(name => name !== 'item_id').join(',') + '\n');
  assert.match((await validateProject(project)).errors[0], /missing schedule columns: item_id/);
});

test('build a second project in isolation with only its own room', async t => {
  const project = await mkdtemp(join(tmpdir(), 'turnkey-second-project-'));
  t.after(() => rm(project, { force: true, recursive: true }));
  const model = join(project, 'rooms', 'sunroom', 'model');
  await mkdir(model, { recursive: true });
  await writeFile(join(model, 'build.mjs'), `export const levelId = ''; export function buildRoom({ THREE }) { const group = new THREE.Group(); group.name = 'fixture-sunroom'; return group; }`);
  await promisify(execFile)(process.execPath, [cli, 'validate', '--project', project]);
  await promisify(execFile)(process.execPath, [cli, 'build', '--project', project]);
  const html = await readFile(join(project, 'dist', 'index.html'), 'utf8');
  assert.match(html, /<canvas|id="scene"/);
  const manifest=JSON.parse(await readFile(join(project,'dist','turnkey-viewer.json'),'utf8'));
  assert.equal(manifest.buildId,createHash('sha256').update(JSON.stringify(manifest.files)).digest('hex'));
  assert.equal(manifest.files[0].path,'design.html');
  const output = join(project, 'dist', 'bundle');
  const js = await Promise.all((await readdir(output)).filter(file => file.endsWith('.js')).map(file => readFile(join(output, file), 'utf8')));
  assert.ok(js.some(source => source.includes('fixture-sunroom')), 'fixture model is reachable from the production catalog');
});


test('the catalog publishes only declared selection fields and the chosen public render',async t=>{
  const root=await mkdtemp(join(tmpdir(),'turnkey-catalog-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  async function file(path,content) {
    const full=join(root,path);
    await mkdir(join(full,'..'),{recursive:true});
    await writeFile(full,content);
  }
  const roomCode=`export const levelId='terrace', options=['','orchard-view','oak','survey-check'], DEFAULT_OPTION='oak';
    export function buildRoom({THREE,option}) {
      const group=new THREE.Group();
      group.userData.onActivate=()=>{document.body.dataset.roomOption=option;};
      group.add(new THREE.Mesh(new THREE.BoxGeometry(1,.1,1),new THREE.MeshStandardMaterial()));
      return group;
    }`;
  await file('project/viewer.mjs',"export default {existingConditionOption:'survey-check'};");
  await file('rooms/sapling/model/build.mjs',roomCode);
  await file('house/levels/terrace/model/build.mjs','export const elevationMm=150; export const buildLevel=({THREE})=>new THREE.Group();');
  await file('house/levels/terrace/permit.json','{"notes":"PRIVATE_PERMIT"}');
  await file('house/levels/terrace/model/plan.mjs',"throw Error('PRIVATE_PLAN');");
  for(const id of ['orchard','terrarium']){
    await file(`rooms/${id}/model/build.mjs`,roomCode);
    await file(`rooms/${id}/accepted-target.json`,JSON.stringify({room_id:id,status:'accepted',option_id:'orchard-view',
      display_name:'Orchard design',owner_notes:'PRIVATE_SELECTION',render:`rooms/${id}/preview/public/render.svg`}));
    await file(`rooms/${id}/preview/unrelated-accepted.png`,'PRIVATE_OTHER_IMAGE');
    await file(`rooms/${id}/existing-conditions.json`,'{"notes":"PRIVATE_EXISTING"}');
    await file(`rooms/${id}/permit-changes.json`,'{"notes":"PRIVATE_CHANGES"}');
  }
  await file('rooms/orchard/preview/public/render.svg','<svg xmlns="http://www.w3.org/2000/svg"><title>PUBLIC_ORCHARD_IMAGE</title></svg>');
  await file('rooms/terrarium/evidence/private.svg','<svg xmlns="http://www.w3.org/2000/svg"><title>PRIVATE_EVIDENCE</title></svg>');
  await mkdir(join(root,'rooms/terrarium/preview/public'),{recursive:true});
  await symlink(join(root,'rooms/terrarium/evidence/private.svg'),join(root,'rooms/terrarium/preview/public/render.svg'));
  await promisify(execFile)(process.execPath,[cli,'build','--project',root]);
  const output=join(root,'dist','bundle');
  const bundle=(await Promise.all((await readdir(output)).map(name=>readFile(join(output,name),'utf8')))).join('')
    .replace(/data:[\w/+.-]+;base64,([A-Za-z0-9+/=]+)/g,(_,encoded)=>Buffer.from(encoded,'base64').toString());
  assert.ok(bundle.includes('PUBLIC_ORCHARD_IMAGE'),'chosen render is in the bundle');
  assert.equal(bundle.match(/PRIVATE_(?:PERMIT|PLAN|SELECTION|OTHER_IMAGE|EXISTING|CHANGES|EVIDENCE)/)?.[0],undefined);

  if(!process.env.PLAYWRIGHT_MODULE)return;
  const {createServer}=await import('vite');
  const {createProjectConfig}=await import('../lib/project-config.mjs');
  const config=await createProjectConfig(root);
  const server=await createServer({...config,logLevel:'error',server:{...config.server,host:'127.0.0.1',port:0}});
  await server.listen();
  t.after(()=>server.close());
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const url='http://127.0.0.1:'+server.httpServer.address().port;
  await page.goto(url+'/?scope=room/orchard');
  const render=page.getByRole('link',{name:'Accepted render'});
  await render.waitFor();
  assert.match(await render.evaluate(async link=>(await fetch(link.href)).text()),/PUBLIC_ORCHARD_IMAGE/);
  const dropdown=page.locator('#option');
  const waitForRoom=option=>page.waitForFunction(id=>document.body.dataset.roomOption===id,option);
  await waitForRoom('orchard-view');
  await dropdown.selectOption({label:'Previous design (comparison)'});
  await waitForRoom('');
  assert.equal(new URL(page.url()).searchParams.get('option'),'');

  // Default clears the request even when the builder also accepts a blank option.
  await page.goto(url+'/?scope=room/sapling&option=');
  await waitForRoom('');
  await dropdown.selectOption('orchard-view');
  await waitForRoom('orchard-view');
  await dropdown.selectOption({label:'Default'});
  await page.waitForFunction(()=>document.body.dataset.roomOption!=='orchard-view');
  assert.equal(new URL(page.url()).searchParams.has('option'),false);
  assert.equal(await page.locator('body').getAttribute('data-room-option'),'oak');
  await page.goto(url+'/?scope=room/orchard&condition=demolition');
  await page.waitForFunction(()=>document.querySelector('#option')?.querySelector('option[value="orchard-view"]'));
  assert.equal(await page.locator('#option option[value="survey-check"]').count(),0);
  await page.goto(url+'/?scope=room/terrarium');
  await page.waitForFunction(()=>document.querySelector('#option')?.querySelector('option[value="orchard-view"]'));
  assert.equal(await render.isVisible(),false);
});

test('assembled rooms keep their accepted furniture options, galleries and proposed drawings', async t => {
  const root=await mkdtemp(join(tmpdir(),'turnkey-room-options-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  async function file(path,source) {
    const target=join(root,path);
    await mkdir(join(target,'..'),{recursive:true});
    await writeFile(target,source);
  }
  const rooms=[
    {id:'loom',levelId:'deck',choice:'linen',sole:true},
    {id:'kiln',levelId:'deck',choice:'clay',sole:false},
    {id:'press',levelId:'mezzanine',choice:'ink',sole:true},
  ];
  for(const room of rooms) {
    const {id,levelId,choice,sole}=room, options=[choice,id+'-alternate'];
    await file(`rooms/${id}/model/build.mjs`,`
      export const levelId=${JSON.stringify(levelId)}, options=${JSON.stringify(options)};
      export function buildRoom({THREE}) { return new THREE.Group(); }`);
    await file(`rooms/${id}/accepted-target.json`,JSON.stringify({status:'accepted',option_id:choice,sole_design:sole}));
    const images=options.map(option=>({kind:'render',option,title:option,url:option+'.png'}));
    await file(`rooms/${id}/preview/gallery.mjs`,`export const owner='${id}', images=${JSON.stringify(images)};`);
  }
  for(const level of ['deck','mezzanine']) {
    await file(`house/levels/${level}/model/build.mjs`,`export const elevationMm=100;
      export function buildLevel({THREE,option}) {const group=new THREE.Group();group.userData.shellOption=option;return group;}`);
  }
  await file('project/viewer.mjs',`export default {drawings:{
    records:{baseline:id=>({id}),changes:()=>({})},
    buildLevel:({rooms})=>Object.fromEntries(rooms.map(input=>[input.baseline.id,input.option])),
    buildPreview:({THREE,model})=>{const group=new THREE.Group();group.userData.roomOptions=model;return group;}
  }};`);
  const {createServer}=await import('vite');
  const {createProjectConfig}=await import('../lib/project-config.mjs');
  const config=await createProjectConfig(root);
  const server=await createServer({...config,logLevel:'error',server:{...config.server,middlewareMode:true,hmr:false}});
  t.after(()=>server.close());
  const THREE=await import('three');
  const {loadCatalog}=await server.ssrLoadModule('/@turnkey/designs.mjs');
  const catalog=await loadCatalog();
  assert.equal(await catalog.defaultOptionFor('house'),'');
  assert.deepEqual((await catalog.optionsFor('house')).map(row=>row.id),['clay','kiln-alternate']);
  for(const option of ['', 'kiln-alternate']) {
    const kiln=option||'clay', chosen={loom:'linen',kiln,press:'ink'};
    const model=await catalog.build('house',THREE,{option});
    for(const [id,expected] of Object.entries(chosen)) assert.equal(model.getObjectByName(id).userData.designOption,expected);
    assert.equal(model.getObjectByName('deck').userData.shellOption,'');
    assert.equal(model.getObjectByName('mezzanine').userData.shellOption,'ink');
    assert.deepEqual((await catalog.previewsFor('house',{option})).map(row=>row.title).sort(),Object.values(chosen).sort());
    const sheets=await catalog.build('house',THREE,{option,condition:'proposed',view:'plan'});
    assert.deepEqual(Object.assign({},...sheets.children.map(sheet=>sheet.userData.roomOptions)),chosen);
  }
  assert.deepEqual(await catalog.optionsFor('level/mezzanine'),[{id:'ink',label:'ink'}]);
  const single=await catalog.build('level/mezzanine',THREE,{option:'stale-link'});
  assert.equal(single.children[0].userData.shellOption,'ink');
  assert.equal(single.getObjectByName('press').userData.designOption,'ink');
});

test('the plugin serves the mounted editor and archives relative modules using the same build inventory',async()=>{
  const files=new Map();
  await projectViewerPlugin().generateBundle.call({emitFile:file=>files.set(file.fileName,file.source)});
  const manifest=JSON.parse(files.get('turnkey-viewer.json'));
  assert.equal(createHash('sha256').update(JSON.stringify(manifest.files)).digest('hex'),manifest.buildId);
  for (const entry of manifest.files) {
    assert.equal(createHash('sha256').update(files.get(manifest.sourcePrefix+entry.path)).digest('hex'),entry.sha256);
  }
  assert.match(files.get('design.html'),/"\.\/project-editor\/bundle\/.+?\.js"/);
  assert.match(files.get('project-editor/design.html'),/"\.\/bundle\/.+?\.js"/);
});

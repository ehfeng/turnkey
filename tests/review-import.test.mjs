import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {prepareReviewImport} from '../preview/review-import.mjs';
import {reviewAssetFields,reviewDigest,validateReviewImport} from '../shared/review-import.mjs';

const draft={name:'Studio side table',source:{text:'Measured from the manufacturer drawing.',url:'https://example.com/table'},
  anchor:'rear-centre',front:'Drawer side',measurements:{width:{value:20,unit:'in'},depth:{value:16,unit:'in'},height:{value:24,unit:'in'}}};
test('a specification creates a stable measured asset and reviewed rear-centre bounds',async()=>{
  const item=await prepareReviewImport(draft),copy=await prepareReviewImport(draft);
  assert.deepEqual(item,copy);
  assert.equal(item.asset.format,'three-object-json');
  assert.deepEqual(item.asset.placementEnvelope,{support:'floor',minMm:[-254,0,0],maxMm:[254,406.4,609.6]});
  assert.deepEqual(await validateReviewImport(JSON.parse(JSON.stringify(item))),item);
  for(const change of [x=>x.asset.widthMm++,x=>x.document.object.children[0].userData={note:'never publish'},
    x=>x.document.images.push({uuid:'image-0',url:'https://example.test/external.png'})]){
    const altered=structuredClone(item);change(altered);await assert.rejects(validateReviewImport(altered));
  }
});
test('a forged measured envelope is rejected even with freshly recomputed document and product digests',async()=>{
  const item=await prepareReviewImport(draft);
  const vertices=item.document.geometries[0].data.attributes.position.array;
  vertices[0]+=2;
  const fields=reviewAssetFields(item.asset,await reviewDigest(item.document));
  item.asset={id:'asset:'+await reviewDigest(fields),...fields};
  await assert.rejects(validateReviewImport(item),/dimensions and anchor/);
});
function glb(external) {
  const vertices=new Float32Array([0,0,0, 1,0,0, 0,1,0, 0,0,0, 0,1,0, 0,0,1]);
  const manifest={asset:{version:'2.0'},scenes:[{nodes:[0]}],nodes:[{mesh:0,extras:{privateNote:'not part of the product'}}],
    meshes:[{primitives:[{attributes:{POSITION:0}}]}],accessors:[{bufferView:0,count:6,type:'VEC3',componentType:5126,min:[0,0,0],max:[1,1,1]}],
    bufferViews:[{buffer:0,byteLength:vertices.byteLength}],buffers:[{byteLength:vertices.byteLength,...(external?{uri:'https://example.test/private.bin'}:{})}]};
  const encoded=Buffer.from(JSON.stringify(manifest)),jsonSize=Math.ceil(encoded.length/4)*4,total=20+jsonSize+8+vertices.byteLength;
  const file=Buffer.alloc(total,32);
  for(const [offset,value] of [[0,0x46546c67],[4,2],[8,total],[12,jsonSize],[16,0x4e4f534a],[20+jsonSize,vertices.byteLength],[24+jsonSize,0x004e4942]])file.writeUInt32LE(value,offset);
  encoded.copy(file,20);Buffer.from(vertices.buffer).copy(file,28+jsonSize);return new Blob([file]);
}
test('an embedded GLB becomes measured static triangles with external resources and extras excluded',async()=>{
  const item=await prepareReviewImport(draft,glb(false),'+X');
  assert.equal(item.document.object.children.length,1);
  assert.equal(JSON.stringify(item.document).includes('privateNote'),false);
  await assert.rejects(prepareReviewImport(draft,glb(true)),/self-contained/);
});

test('measured catalog form delivers an approved asset from a local GLB', {skip:!process.env.PLAYWRIGHT_MODULE},async t=>{
  const [{chromium},{build},{createServer}]=await Promise.all([import(process.env.PLAYWRIGHT_MODULE),import('vite'),import('node:http')]);
  const bundle=await build({logLevel:'silent',configFile:false,build:{write:false,lib:{
    entry:fileURLToPath(new URL('../preview/review-import.mjs',import.meta.url)),name:'Importer',formats:['iife']}}});
  const script=bundle[0].output.find(file=>file.type==='chunk').code;
  const server=createServer((req,res)=>{
    if(req.url==='/import.js'){res.setHeader('Content-Type','text/javascript');res.end(script);return;}
    res.setHeader('Content-Type','text/html');res.end('<main></main><script src="/import.js"></script><script>document.querySelector("main").append(Importer.createReviewImport({onImport:item=>window.product=item}));</script>');
  });
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));t.after(()=>server.close());
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,headless:true,args:['--no-sandbox']});
  t.after(()=>browser.close());const page=await browser.newPage();
  const external=[];
  page.on('request',r=>{if(!r.url().startsWith('http://127.0.0.1:'))external.push(r.url());});
  await page.goto('http://127.0.0.1:'+server.address().port);
  await page.getByLabel('Product name').fill(draft.name);
  await page.getByLabel('Product URL').fill(draft.source.url);
  await page.getByLabel('Product specifications').fill(draft.source.text);
  for(const [key,val] of Object.entries(draft.measurements))await page.getByLabel(key[0].toUpperCase()+key.slice(1),{exact:true}).fill(String(val.value));
  await page.getByLabel('Placement anchor').selectOption(draft.anchor);
  await page.getByLabel('Product front').fill(draft.front);
  await page.getByLabel('Optional embedded 3D model').setInputFiles({name:'model.glb',mimeType:'model/gltf-binary',buffer:Buffer.from(await glb(false).arrayBuffer())});
  await page.getByLabel('GLB front axis').selectOption('+X');
  await page.getByRole('button',{name:'Add measured product'}).click();
  await page.waitForFunction(()=>window.product);
  const expected=await prepareReviewImport(draft,glb(false),'+X');
  assert.deepEqual(await page.evaluate(()=>window.product),expected);
  assert.deepEqual(external,[]);
});

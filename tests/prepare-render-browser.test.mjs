import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import {BoxGeometry, DoubleSide, Group, Mesh, MeshStandardMaterial} from 'three';

test('the first detailed stage frame prepares textures once and matches an ordinary draw pixel for pixel', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:60000,
}, async t=>{
  const entry = fileURLToPath(new URL('../preview/project-stage.mjs', import.meta.url));
  const bundle = await build({configFile:false,envFile:false,publicDir:false,logLevel:'silent',
    build:{write:false,lib:{entry,name:'Fixture',formats:['iife']}}});
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage();
  await page.addScriptTag({content:[bundle].flat()[0].output.find(file=>file.type==='chunk').code});
  const panels = new Group(), shape = new BoxGeometry(.8,.6,.8);
  panels.userData.turnkeyRoomEnvironment = {sigma:.04, matteScale:.4, reflectiveMetalness:.3};
  for(let i=0;i<8;i++) {
    const material = new MeshStandardMaterial({metalness:i/10,transparent:i===0,opacity:i===0?.6:1,side:DoubleSide});
    const panel = new Mesh(shape,material);
    panel.position.set(.5+i%4,.3,i<4?-.5:-1.5);
    panels.add(panel);
  }
  panels.updateMatrixWorld(true);
  const result = await page.evaluate(async document3D=>{
    const image = document.createElement('canvas'), ctx = image.getContext('2d');
    image.width=image.height=16;
    document3D.images=[];document3D.textures=[];
    document3D.materials.forEach((material,i)=>{
      ctx.fillStyle='hsl('+i*40+' 80% 50%)';
      ctx.fillRect(0,0,16,16);
      document3D.images.push({uuid:'img'+i,url:image.toDataURL()});
      document3D.textures.push({uuid:'map'+i,image:'img'+i});
      material.map='map'+i;
    });
    const state={model:{schemaVersion:1,levels:[{id:'pier',name:'Pier',elevationMm:0}],
      rooms:[{id:'atelier',name:'Atelier',levelId:'pier',polygonMm:[[0,0],[4000,0],[4000,2000],[0,2000]]}],
      meshes:[{id:'panels',roomId:'atelier',assetRevision:'a'.repeat(64),editableParameters:[]}],walls:[],openings:[]},
      design:{schemaVersion:1,geometryRevision:'pier-test',instances:[]}};
    async function draw(prepare) {
      const host=document.createElement('main');
      host.style.cssText='width:480px;height:320px';
      document.body.append(host);
      // Exercise the same stage and renderer both times, with only the two
      // eager WebGL operations suppressed for the ordinary draw.
      const calls=[];
      window.__THREE_DEVTOOLS__ = new EventTarget();
      window.__THREE_DEVTOOLS__.addEventListener('observe',({detail:renderer})=>{
        if (!renderer.isWebGLRenderer) return;
        for(const name of ['compile','initTexture']) {
          const original=renderer[name];
          renderer[name]=(...args)=>{
            calls.push(name);
            if (prepare) return original.apply(renderer,args);
          };
        }
      });
      const stage=Fixture.createProjectStage(host,{authored:true,floorNavigation:true,assetBase:'./blobs/',
        fetchAsset:()=>Response.json(document3D)});
      const pixels=()=>host.querySelector('canvas').toDataURL();
      let shell, earlyCount;
      await stage.update(state,null,{fitView:true,onShell(){shell=pixels();earlyCount=calls.length;}});
      const full=pixels(), fullCount=calls.length;
      stage.orbit(45);
      await stage.update(state,null);
      const complete=stage.status().complete;
      stage.dispose();
      host.remove();
      return {shell,full,complete,earlyCount,fullCount,calls};
    }
    const plain=await draw(false), prepared=await draw(true);
    return {same:plain.full===prepared.full,changed:prepared.shell!==prepared.full,
      complete:plain.complete && prepared.complete,early:prepared.earlyCount,full:prepared.fullCount,calls:prepared.calls};
  },panels.toJSON());
  assert.deepEqual(result,{same:true,changed:true,complete:true,early:0,full:9,calls:['compile',...Array(8).fill('initTexture')]});
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, PlaneGeometry } from 'three';
import { surfaceFinish } from 'turnkey/surface-finish';

// Give the two coplanar faces different triangulations, as when a room finish
// covers part of a structural panel. The trim must still occlude both layers.
function studio(mode) {
  const room = new Group();
  const backing = new MeshBasicMaterial({color: 'red'});
  const trim = new MeshBasicMaterial({color: 'lime'});
  const hall = new Mesh(new BoxGeometry(0.1, 3, 22), backing);
  hall.position.set(-3.2, 1.5, 7);
  room.add(hall);
  for (const ceiling of [false, true]) {
    const panel = new Group();
    if (ceiling) {
      panel.userData.ceiling = true;
      panel.position.set(0, 3, 0);
      panel.rotation.x = Math.PI / 2;
    } else {
      panel.userData.wallId = 'studio-wall';
      panel.position.set(0, 1.5, -4);
    }
    const height = ceiling ? 8 : 3;
    const paint = new MeshBasicMaterial({color: ceiling ? 'blue' : 'magenta'});
    const material = mode === 'overlay' ? surfaceFinish(paint) : paint;
    const face = new Mesh(new PlaneGeometry(6, height, 3, 2), material);
    const support = new Mesh(new BoxGeometry(6, height, 0.2), backing);
    support.position.z = -0.1 - ({separate:0.005, hall:0.002}[mode] ?? 0);
    support.visible = mode !== 'reference';
    const rail = new Mesh(new BoxGeometry(0.18, height, 0.12), trim);
    rail.position.z = 0.06;
    panel.add(face, support, rail);
    room.add(panel);
  }
  room.updateMatrixWorld(true);
  return room.toJSON();
}

test('ceiling and wall finishes stay solid during pans and leave foreground trim visible', {
  skip: !process.env.PLAYWRIGHT_MODULE, timeout: 60000,
}, async t => {
  const entry = fileURLToPath(new URL('../preview/project-stage.mjs', import.meta.url));
  const bundle = await build({configFile:false, envFile:false, publicDir:false, logLevel:'silent',
    build:{write:false, lib:{entry, name:'Fixture', formats:['iife']}}});
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(() => browser.close());
  const script = [bundle].flat()[0].output.find(file => file.type === 'chunk').code;
  for (const fallback of [false, true]) await checkPans(browser, script, fallback);
});

async function checkPans(browser, script, fallback) {
  const page = await browser.newPage();
  await page.addScriptTag({content:script});
  const results = await page.evaluate(async ({scenes, fallback}) => {
    if (fallback) {
      const proto = WebGL2RenderingContext.prototype, getExtension = proto.getExtension;
      proto.getExtension = function(name) {
        return name === 'EXT_clip_control' ? null : getExtension.call(this, name);
      };
    }
    let renderer;
    window.__THREE_DEVTOOLS__ = new EventTarget();
    window.__THREE_DEVTOOLS__.addEventListener('observe', ({detail}) => {
      if (detail.isWebGLRenderer) renderer = detail;
    });
    const state = {
      model: {schemaVersion:1, levels:[{id:'loft',name:'Loft',elevationMm:0}],
        rooms:[{id:'studio',name:'Studio',levelId:'loft',polygonMm:[[-3000,-4000],[3000,-4000],[3000,4000],[-3000,4000]]}],
        walls:[], openings:[], meshes:[{id:'panels',roomId:'studio',assetRevision:'a'.repeat(64),editableParameters:[]}]},
      design: {schemaVersion:1,geometryRevision:'loft-test',instances:[]},
    };
    const width = 480, height = 320;
    const image = document.createElement('canvas');
    image.width = width;
    image.height = height;
    const ctx = image.getContext('2d', {willReadFrequently:true});
    const views = [];
    for (const scene of scenes) {
      const host = document.createElement('main');
      host.style.cssText = 'width:480px;height:320px';
      document.body.append(host);
      const stage = Fixture.createProjectStage(host, {authored:true, assetBase:'./blobs/', fetchAsset:()=>Response.json(scene)});
      await stage.update(state, null, {fitView:true});
      if (!stage.status().complete) throw Error('Missing fixture geometry');
      const supported = Boolean(renderer.getContext().getExtension('EXT_clip_control'));
      if (renderer.capabilities.reversedDepthBuffer !== supported) throw Error('Unexpected depth buffer');
      views.push({stage, draw(pose) {
        stage.applyPose(pose);
        const behind = pose.position.map((v, i) => 2 * v - pose.target[i]);
        if (stage.project(behind) || !stage.project(pose.target)) throw Error('Incorrect projected label visibility');
        ctx.drawImage(host.querySelector('canvas'), 0, 0, width, height);
        return ctx.getImageData(140, 112, 200, 96).data;
      }});
    }
    const results = [];
    const [referenceView, overlay, separate, hall] = views;
    const bySurface = {wall:overlay, ceiling:overlay, overview:separate, walk:separate, hall};
    for (const [surface, position, target, zoom=1] of [
      ['wall', [0,1.5,-2], [0,1.5,-4]],
      ['wall', [0,1.5,3.5], [0,1.5,-4]],
      ['wall', [2.4,1.5,-3.6], [0,1.5,-4]],
      ['ceiling', [0,1.6,1], [0,3,0]],
      ['ceiling', [0,1.6,3.6], [0,3,-2.5]],
      ['ceiling', [0,2.7,3.5], [0,3,0]],
      // Both poses are inside the hall. The finish sits 2 mm in front of the wall.
      ['hall', [2.1,1.6,6], [0,1.5,-4], 2.7],
      ['hall', [2.1,1.6,12], [0,1.5,-4], 4.3],
      // A 5 mm physical gap needs no material override, even on a distant
      // overview. Zoom enlarges the comparison region without moving the eye.
      ['overview', [0,1.5,31], [0,1.5,-4], 3],
      ['overview', [2,1.5,36], [0,1.5,-4], 3],
      ['overview', [-3,1.5,46], [0,1.5,-4], 3],
      // Move the same camera back inside, 8 cm from the wall beside the rail.
      // An overview near plane left in place clips the entire finish.
      ['walk', [0.5,1.6,-3.92], [0.5,1.6,-4], 0.54],
      // A foreground surface only 2 cm away must survive even with a distant target.
      ['walk', [0.5,1.6,-3.98], [0.5,1.6,-9], 0.54],
    ]) {
      const step = surface === 'walk' ? 0.01 : 0.35;
      for (const dx of [-step, 0, step]) {
        const pose = {position, target:[target[0] + dx, target[1], target[2]], zoom};
        const reference = referenceView.draw(pose);
        const rendered = bySurface[surface].draw(pose);
        let finish = 0, trim = 0, mismatches = 0;
        // Compare fully covered finish and trim pixels in the central patch.
        // Mixed edge pixels can legitimately include the side of the backing.
        const red = surface === 'ceiling' ? 0 : 255;
        for (let i = 0; i < reference.length; i += 4) {
          if (reference[i] === red && reference[i+2] === 255 && reference[i+1] === 0) finish++;
          else if (reference[i+1] === 255 && reference[i+2] === 0) trim++;
          else continue;
          if (rendered[i] !== reference[i] || rendered[i+1] !== reference[i+1] || rendered[i+2] !== reference[i+2]) mismatches++;
        }
        results.push({fallback,surface,position,dx,finish,trim,mismatches});
      }
    }
    for (const {stage} of views) stage.dispose();
    return results;
  }, {scenes:['reference','overlay','separate','hall'].map(studio), fallback});
  await page.close();
  for (const frame of results) {
    const label = JSON.stringify(frame);
    assert.ok(frame.finish > 5000, label);
    if (frame.surface !== 'walk') assert.ok(frame.trim > 100, label);
    assert.equal(frame.mismatches, 0, label);
  }
}

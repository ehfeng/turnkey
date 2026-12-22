import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {startLocalSourcePreview} from '../server/authoring-local.mjs';

test('the local renderer verifies retained files and can change the camera after the checkout disappears',
  {skip:!process.env.TURNKEY_SOURCE_BROWSER},async t=>{
    const {decodeJpg}=await import('image-in-browser');
    const directory=await mkdtemp(join(tmpdir(),'turnkey-retained-still-'));
    t.after(()=>rm(directory,{force:true,recursive:true}));
    const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',
      '-c','user.name=Fixture','-c','user.email=fixture@example.test',...args],{cwd:directory,encoding:'utf8'}).trim();
    git('init','-qb','main');
    const roomId='studio',levelId='workshop';
    const room=join(directory,'rooms',roomId,'model');
    await mkdir(room,{recursive:true});
    await writeFile(join(room,'build.mjs'),`export function buildRoom({THREE}) {
      const panel=new THREE.Mesh(new THREE.BoxGeometry(2,2,.1),
        ['white','white','white','white','red','blue'].map(color=>new THREE.MeshBasicMaterial({color})));
      panel.position.set(2,1,-2);
      return panel;
    }`);
    git('add','rooms');
    git('commit','-qm','Two-sided panel');
    const state={
      model:{schemaVersion:1,levels:[{id:levelId,name:'Workshop',elevationMm:0}],
        rooms:[{id:roomId,name:'Studio',levelId,polygonMm:[[0,0],[4000,0],[4000,4000],[0,4000]]}],walls:[],openings:[]},
      design:{schemaVersion:1,geometryRevision:'fixture',instances:[]},
    };
    const repositoryPath=join(directory,'.git');
    const host=await startLocalSourcePreview({directory,repositoryPath,projectId:'loom'});
    t.after(()=>host.close());
    const commit=git('rev-parse','HEAD');
    const scene=await host.build({sourceCommit:commit,state,draftPreview:true});
    assert.equal(scene.status,'ready',JSON.stringify(scene.diagnostics));
    const {outputId}=scene;
    assert.equal(await host.retainedSceneFingerprint(outputId),scene.sceneFingerprint);
    await rename(repositoryPath,join(directory,'.removed'));
    for(const orbitDeg of [0,180]) {
      const still=await host.renderStill({outputId,roomId,orbitDeg});
      assert.equal(still.mimeType,'image/jpeg');
      const image=decodeJpg({data:Buffer.from(still.data,'base64')});
      assert.deepEqual([image.width,image.height],[640,480]);
      const {r,g,b}=image.getPixel(320,240);
      assert.ok(orbitDeg ? b>220&&r<30&&g<30 : r>220&&b<30&&g<30);
    }
    const root=join(directory,'source-previews',outputId);
    await assert.rejects(host.renderStill({outputId:'../invalid'}),/Invalid preview output ID/);
    assert.equal(await host.renderStill({outputId:'f'.repeat(64)}),null);
    const script=join(root,'viewer.js');
    await writeFile(script,'changed');
    await assert.rejects(host.renderStill({outputId}),/digest mismatch/);
    await rm(script);
    assert.equal(await host.renderStill({outputId}),null);
    // A fallback rebuild must restore the viewer too, not just return pixels.
    await rename(join(directory,'.removed'),repositoryPath);
    const rebuilt=await host.build({sourceCommit:commit,state,draftPreview:true});
    assert.equal(rebuilt.outputId,outputId);
    const redirect=await host.route(new Request('http://localhost'+rebuilt.viewerUrl));
    const response=await fetch(new URL('viewer.js',redirect.headers.get('location')));
    assert.equal(response.status,200);
    assert.equal(await response.text(),await readFile(script,'utf8'));
    const path=join(root,'manifest.json'),manifest=JSON.parse(await readFile(path,'utf8'));
    manifest.files['../anything']=scene.sceneFingerprint;
    await writeFile(path,JSON.stringify(manifest));
    assert.equal(await host.retainedSceneFingerprint(outputId),null);
    await assert.rejects(host.renderStill({outputId}),/invalid output inventory/);
  });

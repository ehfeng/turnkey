import assert from 'node:assert/strict';
import test from 'node:test';
import {Group, HemisphereLight, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene, Texture} from 'three';
import {prepareRender} from '../preview/prepare-render.mjs';

function imageMap(overrides = {}) {
  const texture = new Texture({complete:true, naturalWidth:16, naturalHeight:16, ...overrides});
  texture.needsUpdate = true;
  return texture;
}

function prepare(scene) {
  const camera = new PerspectiveCamera(), calls = [];
  prepareRender({
    compile(model, view) {
      assert.equal(model, scene);
      assert.equal(view, camera);
      calls.push('compile');
    },
    initTexture(texture) { calls.push(texture); },
  }, scene, camera);
  return calls;
}

test('detailed render batches shaders before uploading each visible, ready image map once', () => {
  const scene = new Scene();
  const maps = ['map','aoMap','emissiveMap','normalMap','bumpMap','roughnessMap','metalnessMap','alphaMap'];
  const textures = maps.map(()=>imageMap());
  const materials = maps.map((key,i)=>new MeshStandardMaterial({[key]:textures[i]}));
  // A second texture sharing pixels can still need its own sampler settings.
  const repeat = textures[0].clone();
  scene.add(new HemisphereLight(), new Mesh(undefined,materials), new Mesh(undefined,materials[0]),
    new Mesh(undefined,new MeshStandardMaterial({map:repeat,emissiveMap:textures[0]})));
  const hidden = new Group();
  hidden.visible = false;
  hidden.add(new Mesh(undefined,new MeshStandardMaterial({map:imageMap()})));
  const otherLayer = new Mesh(undefined,new MeshStandardMaterial({map:imageMap()}));
  otherLayer.layers.set(2);
  const target = imageMap();
  target.isRenderTargetTexture = true;
  scene.add(hidden, otherLayer,
    new Mesh(undefined,new MeshStandardMaterial({visible:false,map:imageMap()})),
    new Mesh(undefined,new MeshStandardMaterial({
      map:imageMap({complete:false}),normalMap:imageMap({naturalWidth:0}),emissiveMap:new Texture(),
      roughnessMap:target,envMap:imageMap(),
    })));
  assert.deepEqual(prepare(scene), ['compile', ...textures, repeat]);
});

test('small, untextured and hidden views use the ordinary draw path', () => {
  const scene = new Scene();
  scene.add(new HemisphereLight(), new Mesh(undefined,new MeshStandardMaterial({map:imageMap()})));
  assert.deepEqual(prepare(scene), []);
  const materials = Array.from({length:32},()=>new MeshStandardMaterial());
  scene.add(new Mesh(undefined, materials));
  assert.deepEqual(prepare(scene), []);
  for (const material of materials) material.map = imageMap();
  scene.visible = false;
  assert.deepEqual(prepare(scene), []);
});

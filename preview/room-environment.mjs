import { PMREMGenerator } from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {lightingBlur,preparedLighting} from './still-lighting.mjs';
import {validateRoomEnvironment} from '../shared/room-environment.mjs';

// Frozen source snapshots can describe a room's reflection rig as data.
// Clone the affected materials because another room can share the same asset.
export function applyRoomEnvironments(root, textureFor) {
  const restores=[];
  const copies=new Map();
  function visit(node,inherited) {
    const profile=node.userData.turnkeyRoomEnvironment??inherited;
    if(node.userData.turnkeyRoomEnvironment!=null) validateRoomEnvironment(profile);
    if(profile && node.material) {
      const {sigma,matteScale,reflectiveMetalness}=profile;
      const key=JSON.stringify([sigma,matteScale,reflectiveMetalness]);
      if(!copies.has(key)) copies.set(key,new Map());
      const materials=copies.get(key);
      function reflect(source) {
        if(!source?.isMeshStandardMaterial || source.envMap) return source;
        if(!materials.has(source)) {
          const target=source.clone();
          target.envMap=textureFor(sigma);
          if(source.metalness<reflectiveMetalness && !(source.clearcoat>0) && !(source.transmission>0)) target.envMapIntensity*=matteScale;
          target.needsUpdate=true;
          materials.set(source,target);
        }
        return materials.get(source);
      }
      const original=node.material;
      node.material=Array.isArray(original)?original.map(reflect):reflect(original);
      restores.push([node,original]);
    }
    for(const child of node.children) visit(child,profile);
  }
  // Put the originals back and return the disposal step. Keeping the detached
  // copies until their replacements are drawn lets both use the same compiled
  // shaders. Three.js discards a shader along with the last material using it.
  function restore() {
    for(const [node,material] of restores) node.material=material;
    return () => {
      for(const group of copies.values()) for(const material of group.values()) material.dispose();
    };
  }
  try {visit(root,null);} catch(error) {restore()();throw error;}
  return restore;
}

export function roomEnvironmentTextures(renderer) {
  const targets=new Map();
  const active=new Set();
  return {
    async prepare() {
      const target = await preparedLighting(renderer);
      if (target) targets.set(lightingBlur,target);
    },
    get(sigma) {
      if(!targets.has(sigma)) {
        const environment=new RoomEnvironment(), generator=new PMREMGenerator(renderer);
        try {targets.set(sigma,generator.fromScene(environment,sigma));}
        finally {generator.dispose();environment.dispose();}
      }
      active.add(sigma);
      return targets.get(sigma).texture;
    },
    finishUpdate() {
      for(const [sigma,target] of targets) if(!active.has(sigma)) {
        target.dispose();targets.delete(sigma);
      }
      active.clear();
    },
    dispose() {for(const target of targets.values()) target.dispose();targets.clear();}
  };
}

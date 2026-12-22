// The only entry point on an isolated, blank page. Never import the viewer or
// read any project state here. These pixels are shared across still jobs.
import {WebGLRenderer, PMREMGenerator} from 'three';
import {RoomEnvironment} from 'three/addons/environments/RoomEnvironment.js';
import {lightingBackground,lightingBlur,lightingBytes,lightingLevels} from '../preview/still-lighting.mjs';

export function bake() {
  const renderer = new WebGLRenderer({antialias:true,preserveDrawingBuffer:true,reversedDepthBuffer:true});
  const gl = renderer.getContext();
  renderer.setClearColor(lightingBackground);
  const generator = new PMREMGenerator(renderer), environment = new RoomEnvironment();
  const target = generator.fromScene(environment, lightingBlur);
  const output = new Uint8Array(lightingBytes);
  if (target.texture.mipmaps.length !== lightingLevels.length) return;
  let offset = 0;
  for (const [level,size] of lightingLevels.entries()) {
    if (target.texture.mipmaps[level].width !== size) return;
    const rgba = new Float32Array(size*size*4);
    for (let face = 0; face < 6; face++) {
      renderer.setRenderTarget(target, face, level);
      gl.readPixels(0,0,size,size,gl.RGBA,gl.FLOAT,rgba);
      if (gl.getError() !== gl.NO_ERROR || !rgba.some(value => value > 0)) return;
      const packed = new Uint8Array(new Float16Array(rgba).buffer);
      output.set(packed, offset);
      offset += packed.byteLength;
    }
  }
  // The caller closes this dedicated page and its entire WebGL context.
  return output.toBase64();
}

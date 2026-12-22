import {CompressedCubeTexture, HalfFloatType, LinearSRGBColorSpace, RGBAFormat, REVISION} from 'three';

// Only the documented RoomEnvironment preset and standard preview background.
// Include the Three release in the format so older retained viewers fall back.
export const stillOrigin = 'https://turnkey-render.invalid';
export const lightingBlur = .04;
export const lightingBackground = '#f3ede1';
export const lightingPath = '/still-room-lighting-v1-' + REVISION + '-' + lightingBackground.slice(1);
export const lightingLevels = [256,128,64,32,16,8];
export const lightingBytes = lightingLevels.reduce((n,size) => n + 6*size*size*4*2, 0);

export async function preparedLighting(renderer) {
  let texture;
  try {
    // Leave ample time to generate the reflection directly if the isolated
    // preparation is unavailable or another job that started it was stopped.
    const response = await fetch(lightingPath, {signal:AbortSignal.timeout(10000)});
    if (!response.ok) return;
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength !== lightingBytes) return;
    // Three's compressed cube container also accepts RGBA data. Its per-face
    // mip lists include level zero, matching the PMREM shader's LOD counts.
    const [base] = lightingLevels;
    const faces = Array.from({length:6}, () => ({width:base,height:base,mipmaps:[]}));
    let offset = 0;
    for (const size of lightingLevels) for (const face of faces) {
      const data = new Uint16Array(buffer, offset, size*size*4);
      face.mipmaps.push({width:size,height:size,data});
      offset += data.byteLength;
    }
    texture = new CompressedCubeTexture(faces, RGBAFormat, HalfFloatType);
    texture.colorSpace = LinearSRGBColorSpace;
    texture.isPMREMTexture = true;
    // Faces were read directly from a render target, in renderer orientation.
    texture.isRenderTargetTexture = true;
    texture.needsUpdate = true;
    renderer.initTexture(texture);
    const gl = renderer.getContext();
    if (gl.getError() === gl.NO_ERROR) return {texture,dispose:()=>texture.dispose()};
  } catch { /* Unavailable optimization. Use the ordinary local generator. */ }
  texture?.dispose();
}

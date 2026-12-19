const imageMaps = ['map', 'aoMap', 'emissiveMap', 'normalMap', 'bumpMap', 'roughnessMap', 'metalnessMap', 'alphaMap'];

function readyImage(texture) {
  if (!texture?.isTexture || texture.isRenderTargetTexture || !texture.version) return false;
  const image = texture.image;
  if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) return image.width > 0 && image.height > 0;
  return image?.complete && image.naturalWidth > 0 && image.naturalHeight > 0;
}

// Submit shader compilation together, then upload images while the driver
// links the programs. The scene's lighting and cutaway must already be set.
export function prepareRender(renderer, scene, camera) {
  const materials = new Set(), textures = new Set();
  function collect(material) {
    if (!material?.visible || materials.has(material)) return;
    materials.add(material);
    for (const key of imageMaps) {
      const texture = material[key];
      if (readyImage(texture)) textures.add(texture);
    }
  }
  scene.traverseVisible(object => {
    if (!object.material || !object.layers.test(camera.layers)) return;
    if (Array.isArray(object.material)) object.material.forEach(collect);
    else collect(object.material);
  });
  // A second pass through the scene costs more than it saves on simple views.
  if (materials.size < 8 || textures.size < 4) return;
  renderer.compile(scene, camera);
  for (const texture of textures) renderer.initTexture(texture);
}

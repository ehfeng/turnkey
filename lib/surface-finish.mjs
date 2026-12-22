/**
 * Give the visible finish priority over an intentionally coplanar backing.
 * Apply only to the finish face. Other meshes can keep sharing the original.
 */
export function surfaceFinish(material) {
  if (!material?.isMaterial) throw new TypeError('surfaceFinish expects one Three.js material');
  const finish = material.clone();
  // Account for depth variation across a pixel at shallow viewing angles.
  // The constant term also separates surfaces viewed straight on.
  finish.polygonOffset = true;
  finish.polygonOffsetFactor = -0.25;
  finish.polygonOffsetUnits = -4;
  return finish;
}

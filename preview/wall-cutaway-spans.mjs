import { Plane, Vector3 } from 'three';
import { planToScene } from '../lib/frame.mjs';

export function cutawayWallFrame({ startMm, endMm }, owner) {
  const [origin, end] = [startMm, endMm].map(([x, y]) =>
    new Vector3(...planToScene(x, y, 0)).applyMatrix4(owner.matrixWorld));
  const along = end.sub(origin);
  along.y = 0;
  const lengthSq = along.lengthSq(), axis = along.clone().normalize();
  const plane = new Plane().setFromNormalAndCoplanarPoint(new Vector3(-axis.z, 0, axis.x), origin);
  return {
    plane,
    contains(point, span) {
      const t = ((point.x - origin.x) * along.x + (point.z - origin.z) * along.z) / lengthSq;
      return (span.start === 0 || t >= span.start) && (span.end === 1 || t <= span.end);
    },
    clippingPlanes(span) {
      // Floor focus only translates levels vertically, along these planes.
      const planes = [];
      if (span.start > 0) planes.push(new Plane().setFromNormalAndCoplanarPoint(axis, origin.clone().addScaledVector(along, span.start)));
      if (span.end < 1) planes.push(new Plane().setFromNormalAndCoplanarPoint(axis.clone().negate(), origin.clone().addScaledVector(along, span.end)));
      return planes;
    },
  };
}

// Every pass uses the original mesh and material inputs. Clipping only changes
// which part is drawn, so the opaque partition still writes its normal depth.
export function cutawaySpanMesh(source) {
  const mesh = source.clone(false);
  mesh.name = '';
  mesh.userData = { cutawayPass: true };
  mesh.position.set(0, 0, 0);
  mesh.quaternion.identity();
  mesh.scale.setScalar(1);
  mesh.matrix.identity();
  mesh.matrixAutoUpdate = false;
  mesh.matrixWorldAutoUpdate = true;
  mesh.matrixWorldNeedsUpdate = true;
  mesh.raycast = () => {};
  source.add(mesh);
  return mesh;
}

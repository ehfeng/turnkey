import * as THREE from 'three';

// The tree is in the demo's world coordinates so the living floor can rest
// in the fork and the upper platforms can tuck against the trunk.
export function sampleTree() {
  const tree = new THREE.Group();
  tree.name = 'Canopy tree';
  const barkColors = ['#664631', '#795338', '#865d41', '#956947', '#a77750'].map(color => new THREE.Color(color));
  const bark = new THREE.MeshStandardMaterial({vertexColors:true, flatShading:true, roughness:1});
  const reference = new THREE.Vector3(0, 0, 1);

  function branch(nodes, sides = 8) {
    const centers = nodes.map(([x, y, z]) => new THREE.Vector3(x, y, z));
    const vertices = [], colors = [], indices = [];
    for (const [i, center] of centers.entries()) {
      const before = centers[Math.max(0, i - 1)], after = centers[Math.min(i + 1, centers.length - 1)];
      const axis = after.clone().sub(before).normalize();
      const side = reference.clone().cross(axis).normalize();
      const tangent = axis.clone().cross(side);
      for (let j = 0; j < sides; j++) {
        const angle = j / sides * Math.PI * 2 + i * .065;
        const radius = nodes[i][3] * (1 + Math.cos(j * 2.4) * .12);
        vertices.push(...center.clone()
          .addScaledVector(side, Math.cos(angle) * radius)
          .addScaledVector(tangent, Math.sin(angle) * radius));
        colors.push(...barkColors[(j * 7 + i) % barkColors.length].toArray());
        if (i === 0) continue;
        const a = (i - 1) * sides + j, b = (i - 1) * sides + (j + 1) % sides;
        indices.push(a, b, a + sides, b, b + sides, a + sides);
      }
    }
    const lastRing = (centers.length - 1) * sides;
    for (let j = 1; j < sides - 1; j++) indices.push(0, j + 1, j, lastRing, lastRing + j, lastRing + j + 1);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    tree.add(new THREE.Mesh(geometry, bark));
  }

  branch([
    [-.75,-3.25,-4.7,1.33], [-.48,-2.2,-4.5,1.19], [-.62,-.7,-4.32,1],
    [-.94,1.1,-4.3,.87], [-1.58,2.95,-4.47,.71], [-1.84,4.65,-4.74,.57],
    [-1.55,6.14,-5.1,.47], [-1.05,7.35,-5.51,.3], [-.68,8.15,-5.66,.06],
  ], 10);

  // Main floor braces and the branches cradling the loft and lookout deck.
  branch([[-.5,-2.5,-4.37,.66], [1.21,-1.67,-3.96,.53], [3.36,-.59,-3.92,.4], [5.84,-.38,-4.09,.26], [8.62,-.16,-4.3,.07]]);
  branch([[.72,-2.02,-3.99,.45], [1.65,-1.39,-2.6,.35], [2.44,-.64,-1.56,.26], [3.98,-.21,-.52,.08]]);
  branch([[-1.12,1.54,-4.6,.46], [0,2.02,-4.68,.36], [1.81,2.57,-4.79,.25], [4.12,2.66,-4.8,.08]]);
  branch([[-1.83,4.16,-4.9,.44], [-.49,4.69,-5.15,.35], [1.66,5.38,-5.04,.21], [3.63,5.49,-4.8,.08]]);

  // The crowns grow to the west and north, keeping the open deck in view.
  branch([[-1.41,2.62,-4.48,.49], [-2.78,3.57,-4.69,.38], [-3.83,4.59,-4.83,.24], [-4.68,5.71,-5.02,.08]]);
  branch([[-2.75,3.65,-4.68,.25], [-3.45,4.31,-3.59,.2], [-4.13,5.04,-2.43,.12], [-4.37,5.53,-2.21,.05]]);
  branch([[-1.8,4.57,-4.9,.42], [-2.48,5.72,-5.97,.32], [-3.08,7.2,-6.49,.21], [-3.73,8.12,-6.58,.06]]);
  branch([[-1.55,6,-5.16,.38], [-.5,6.58,-6.12,.3], [.78,7.27,-6.88,.21], [2.43,7.8,-7.66,.07]]);
  branch([[.04,6.81,-6.45,.27], [.82,7.41,-7.3,.19], [1.09,8.02,-7.84,.08]]);

  // Exposed roots curl under the living floor.
  branch([[-.64,-2.55,-4.4,.67], [-1.64,-2.91,-3.97,.46], [-2.66,-3.28,-3.04,.25], [-4,-3.39,-2.93,.07]]);
  branch([[-.38,-2.62,-4.64,.65], [.32,-3.06,-5.53,.41], [1.81,-3.3,-5.82,.21], [3.18,-3.43,-6,.06]]);
  branch([[-.69,-2.78,-4.48,.58], [-.77,-3.08,-3.57,.35], [-1.08,-3.29,-2.57,.24], [-.88,-3.42,-1.62,.07]]);
  branch([[-.86,-2.59,-4.75,.58], [-1.84,-3.02,-5.62,.35], [-2.87,-3.31,-6.31,.2], [-3.67,-3.45,-6.58,.06]]);

  const leaf = new THREE.IcosahedronGeometry(1, 1);
  const leafColors = ['#294b39','#355d43','#46724d','#638360','#839553'];
  const foliage = leafColors.map(color => new THREE.MeshStandardMaterial({color, flatShading:true, roughness:1}));
  const clusters = [
    [-4.76,5.94,-5.13,1.53,.61,1.03,0], [-4.17,6.28,-5.61,1.64,.64,1.16,2],
    [-5.23,6.27,-5.54,1.32,.58,.94,1], [-4.42,6.49,-5.2,.95,.44,.88,3],
    [-4.33,5.62,-2.22,1.6,.59,1.04,1], [-3.79,5.84,-2.56,1.31,.62,1.08,2],
    [-4.69,5.99,-2.12,1.13,.46,.85,3], [-3.26,5.75,-2.65,.74,.42,.7,4],
    [-3.84,8.01,-6.79,1.74,.71,1.3,1], [-3.38,8.28,-6.6,1.58,.57,1.22,2],
    [-4.43,8.26,-6.8,1.02,.49,.96,3], [-3.45,8.63,-6.64,1.16,.48,.89,3],
    [-1.2,7.93,-5.68,1.5,.71,1.14,0], [-1.42,8.3,-6.02,1.47,.58,1.15,2],
    [-.46,8.48,-6.23,1.28,.59,1.04,3], [-1.18,8.68,-5.65,.96,.43,.85,4],
    [1.96,7.76,-7.63,1.75,.65,1.08,1], [2.38,8.15,-7.81,1.34,.53,1.06,3],
    [.75,8.09,-7.76,1.32,.56,1.11,2], [3.45,8.02,-7.91,.86,.46,.77,2],
  ];
  for (const [i, [x, y, z, w, h, d, color]] of clusters.entries()) {
    const cluster = new THREE.Mesh(leaf, foliage[color]);
    cluster.position.set(x, y, z);
    cluster.scale.set(w, h, d);
    cluster.rotation.set(.06 * (i % 3), i * .78, .15 * (i % 4 - 1));
    tree.add(cluster);
  }

  // Three brass lanterns on separate boughs give the tree a human scale.
  const chain = new THREE.CylinderGeometry(.014, .014, 1, 5);
  const rim = new THREE.CylinderGeometry(.142, .125, .053, 6);
  const crystal = new THREE.OctahedronGeometry(.155);
  const brass = new THREE.MeshStandardMaterial({color:'#98663c', roughness:.48, metalness:.27});
  const amber = new THREE.MeshStandardMaterial({color:'#f7c361', emissive:'#c48130', emissiveIntensity:.45, roughness:.39});
  function lantern(x, top, z, drop) {
    const cord = new THREE.Mesh(chain, brass);
    cord.position.set(x, top - drop / 2, z);
    cord.scale.y = drop;
    const glow = new THREE.Mesh(crystal, amber);
    glow.position.set(x, top - drop - .16, z);
    glow.scale.y = 1.25;
    const cap = new THREE.Mesh(rim, brass);
    cap.position.set(x, top - drop - .025, z);
    tree.add(cord, glow, cap);
  }
  lantern(-3.55,4.4,-2.83,.83);
  lantern(-2.8,3.71,-4.69,.64);
  lantern(1.25,7.39,-7.14,1.03);
  tree.updateMatrixWorld(true);
  return tree;
}

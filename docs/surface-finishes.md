# Preventing flicker on flat surfaces

Give each visible patch of a wall, floor or ceiling one owner. Two opaque faces on the same plane can compete for the same pixels. As the camera moves, different parts of the backing show through the finish. This is called *z-fighting*.

## Choose where to draw the finish

- **A color or texture change** belongs on the existing face. Reuse the wall or ceiling geometry.
- **A physical layer** such as paneling has thickness. Model its measured faces, including the edges visible at openings. Remove redundant faces where the layer replaces part of the shell.
- **A flush overlay** such as a painted stripe may need its own mesh to stay editable. Keep its real coordinates and give the overlay material priority using `surfaceFinish`.

The level builder owns the shared shell. Check what the level already supplies before adding a room finish. Name both meshes so a warning can identify the pair. Mark ceilings and walls for cutaways as usual. Those tags control visibility and do not decide which material wins a depth tie.

## Draw an intentional overlay

This example puts a stripe on the room-facing side of a wall at local z = 0, with its normal pointing toward +Z.

```js
import { surfaceFinish } from 'turnkey/surface-finish';

export function addStripe({ THREE, wall, paint }) {
  const stripe = new THREE.Mesh(
    new THREE.PlaneGeometry(1.2, 0.1),
    surfaceFinish(paint),
  );
  stripe.name = 'painted-stripe';
  stripe.position.set(0, 1.2, 0);
  wall.add(stripe);
}
```

`surfaceFinish(material)` returns a clone with a small, slope-dependent polygon offset. The original paint remains available to other objects. The helper leaves geometry, picking, measurements and depth testing unchanged. Use it on the single opaque finish that should win, with ordinary depth testing and depth writes enabled. For a mesh with several materials, apply it only to the relevant face material. Giving both layers the same offset keeps the tie.

## Check the result

A full source build returns advisory `renderWarnings` on `preview_working_copy` and `review_working_copy`. A `coplanar_overlap` includes `owners`, `areaM2` and `pointM`. A `surface_check_incomplete` means the checker could not inspect the scene. Placement diagnostics remain separate. Room-only drafts and previews reopened from a published revision skip the check. Run a full review before publishing.

The check looks for faces on the same plane. Separate physical layers can also flicker when viewed from far away. The project viewer increases the camera's near clipping distance when there is clear space in front of the house and restores the close limit as the camera moves inside.

Run `turnkey validate --project ./my-house`. Each warning identifies two surfaces, their overlap area and a sample point in the reported scene's coordinates, in metres with Y up. A room warning uses the room frame. A house warning includes room placement and level elevation.

The check looks for exposed, coplanar patches of at least 0.01 m² on separate opaque meshes. It reports up to 20 warnings per scene. This is an advisory check of static geometry. It can miss small, hidden or highly detailed overlaps. An assembly check uses the default room options, so preview other options alongside the level shell as well.

Pan close to the surface, then view it from across the room and at a shallow angle. The finish should stay solid and nearby trim should still cover it. Check the whole house at a distance as well.

Turnkey's browser regression compares wall and ceiling pixels with the backing hidden, then visible. It also checks a 5 mm gap at three overview distances before returning to an eye-level view close to the wall. Run the test from a Turnkey checkout after `npm ci`.

```sh
node_modules/.bin/playwright-core install --only-shell chromium
PLAYWRIGHT_MODULE=playwright-core node --test tests/surface-finish-browser.test.mjs
```

import {readFileSync} from 'node:fs';

// The source compiler and the isolated preview Worker use the same local
// files. Keep Node, filesystem access and binary assets out of Worker code.
export const previewBrand = readFileSync(new URL('../preview/brand.css',import.meta.url),'utf8')
  .replace(/url\("\.\/brand\/([a-z0-9-]+\.woff2)\?inline"\)/g, (_,name) => {
    const font=readFileSync(new URL('../preview/brand/'+name,import.meta.url));
    return 'url("data:font/woff2;base64,'+font.toString('base64')+'")';
  });

// Apply only typography to older documents. Their layout, brand colors and
// controls belong to the viewer revision that was saved with the model.
const faces = previewBrand.match(/@font-face\s*\{[^}]*\}/g);
const tokens = previewBrand.match(/^  --(?:sans|display|mono):[^;]+;/gm);
if (faces?.length !== 6 || faces.some(face=>!face.includes('data:font/woff2;base64,')) || tokens?.length !== 3)
  throw Error('The preview stylesheet must contain the embedded Turnkey fonts and role definitions.');

export const previewTypography = `${faces.join('\n')}
:root {
${tokens.join('\n')}
}
:root, body, button, input, select, textarea, .stage-floor-navigation, .room-camera button, .draft-label,
.tk-review-nav, .tk-review-tools, .tk-review-sheets { font-family: var(--sans); }
h1, h2, h3, h4, h5, h6 { font-family: var(--display); font-weight: 700; letter-spacing: -.02em; }
code, kbd, samp, pre, time, input[type=number], .tk-review-form :is(input,textarea), .tk-review-reading,
.tk-dimensions text, .tk-review-sheet h3,
:root:has(#workspace) :is(#revision, #branches, #model-info, #status, .caption) {
  font-family: var(--mono); font-weight: 400; font-variant-numeric: tabular-nums;
}
`;

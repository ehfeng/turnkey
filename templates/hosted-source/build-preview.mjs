import {mkdir,writeFile} from 'node:fs/promises';
import {previewTypography} from 'turnkey/preview-typography-node';

// Only the preview Worker needs the embedded fonts. Build them from the
// installed Turnkey release, independent of any user's project files.
const out=new URL('./dist/',import.meta.url);
await mkdir(out,{recursive:true});
await writeFile(new URL('preview-typography.mjs',out),
  'export const previewTypography = '+JSON.stringify(previewTypography)+';\n');

import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {policyContent, policySettings} from '../../hosted/public-policies.mjs';

const root = new URL('../../',import.meta.url);
const dir = resolve('dist/policies');
await mkdir(dir, {recursive:true});
const settings = policySettings(JSON.parse(process.env.TURNKEY_PUBLIC_POLICIES || '{}'), {draft:true});
const read = path => readFile(new URL(path,root),'utf8');
let css = await read('preview/brand.css');
for (const [source,file] of css.matchAll(/\.\/brand\/([\w-]+\.woff2)\?inline/g)) {
  const font = await readFile(new URL('preview/brand/'+file,root));
  css = css.replace(source,'data:font/woff2;base64,'+font.toString('base64'));
}
css += await read('hosted/public.css') + await read('hosted/public-guide.css');
const logo = await read('preview/brand/lockup.svg');
for (const kind of ['privacy','terms']) {
  const {title,html} = policyContent(kind,settings,{draft:true});
  const page = `<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${title} · Turnkey draft</title><style>${css}
    .mast svg{width:132px;height:32px}.mast a{margin-left:auto}
    @media print{.guide nav,.mast a{display:none}.guide-layout{display:block}.guide section{break-inside:avoid}}
    </style><header class="mast wrap">${logo}
    ${kind==='terms'?'<a href="privacy.html">Privacy policy</a>':'<a href="terms.html">Terms of use</a>'}</header>
    <main>${html.replace('href="/docs/privacy"','href="privacy.html"')}</main></html>`;
  const path = resolve(dir,kind+'.html');
  await writeFile(path,page);
  console.log(path);
}

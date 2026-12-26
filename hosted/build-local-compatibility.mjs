import {createHash} from 'node:crypto';
import {readdir, readFile, realpath, writeFile} from 'node:fs/promises';
import {relative, resolve, sep} from 'node:path';

const supportedLegacyFields=new Set(['name','main','compatibility_date','compatibility_flags','keep_vars','vars','assets',
  'durable_objects','r2_buckets','browser','services','workers_dev','preview_urls','route','routes','migrations','previews']);

export async function loadLocalCompatibility(profile) {
  const local=profile?.localCompatibility;
  if (local===undefined) return undefined;
  if (profile.compatibilityWorker!==undefined) throw Error('Choose one compatibility implementation.');
  for (const field of ['module','config']) {
    if (typeof local?.[field]!=='string' || !local[field].length) throw Error('Supply localCompatibility.'+field+'.');
  }
  const [module,configText]=await Promise.all([realpath(local.module),readFile(local.config,'utf8')]);
  const config=JSON.parse(configText);
  if (config?.name!==profile.name) throw Error('Local compatibility must deploy to the existing Worker named in its configuration.');
  const unsupported=Object.keys(config).find(key=>!supportedLegacyFields.has(key));
  if (unsupported) throw Error('Unsupported legacy Worker configuration field '+unsupported+'.');
  if (config.assets?.binding!=='ASSETS') throw Error('Local compatibility requires the legacy ASSETS binding.');
  return {module,config};
}

function retainedNamespace(binding, bindings, workerName) {
  const scriptName=entry=>entry.script_name??workerName;
  const candidates=bindings.filter(entry=>entry.class_name===binding.class_name &&
    scriptName(entry)===scriptName(binding) && entry.environment===binding.environment);
  const match=candidates.find(entry=>entry.name===binding.name) ?? (candidates.length===1 ? candidates[0] : undefined);
  if (match) return match.name;
  // These optional namespaces live on other Workers. The retained uploader
  // checks their exact bindings on the active version before uploading any code.
  if (['HOME_DIRECTORY','HOME_PROJECTS'].includes(binding.name) && !candidates.length &&
      binding.script_name!==workerName && !bindings.some(entry=>entry.name===binding.name)) {
    bindings.push(binding);
    return binding.name;
  }
  throw Error('Expected one existing Durable Object binding for '+binding.name+'.');
}

export function localWorkerConfig(app, {config:legacy}) {
  const {name}=app;
  const bindings=[...(legacy.durable_objects?.bindings??[])];
  const aliases=Object.fromEntries(app.durable_objects.bindings.map(binding=>[
    binding.name, retainedNamespace(binding,bindings,name)
  ]));
  const buckets=legacy.r2_buckets??[];
  for (const bucket of app.r2_buckets) {
    if (!buckets.some(existing=>existing.binding===bucket.binding && existing.bucket_name===bucket.bucket_name))
      throw Error('Expected existing R2 binding '+bucket.binding+' for the selected bucket.');
    aliases[bucket.binding]=bucket.binding;
  }
  if (app.browser) {
    if (legacy.browser && legacy.browser.binding!==app.browser.binding)
      throw Error('The retained Browser Run binding must be named '+app.browser.binding+'.');
    aliases.BROWSER=app.browser.binding;
  }
  return {
    vars:app.vars,
    aliases,
    config:{
      name,
      main:'consolidated-worker.mjs',
      compatibility_date:legacy.compatibility_date??app.compatibility_date,
      compatibility_flags:legacy.compatibility_flags??[],
      keep_vars:true,
      ...(app.browser ? {browser:app.browser} : {}),
      durable_objects:{bindings},
      r2_buckets:buckets,
      services:legacy.services??[],
      vars:legacy.vars??{},
    },
  };
}

async function embedAssets(output, assets) {
  const app=resolve(assets,'app');
  const files=(await readdir(app,{recursive:true,withFileTypes:true})).filter(entry=>entry.isFile());
  const entries=await Promise.all(files.map(async entry=>{
    const filename=resolve(entry.parentPath,entry.name);
    const path='/'+relative(assets,filename).split(sep).map(encodeURIComponent).join('/');
    const bytes=await readFile(filename);
    return [path,{body:bytes.toString('base64'),size:bytes.length,etag:createHash('sha256').update(bytes).digest('hex')}];
  }));
  entries.sort(([a],[b])=>a.localeCompare(b));
  await writeFile(resolve(output,'consolidated-assets.mjs'),'export default '+JSON.stringify(Object.fromEntries(entries))+';\n');
}

export function modulePath(output,path) {
  return JSON.stringify('./'+relative(output,path).split(sep).join('/'));
}

export async function writeLocalWorker(local, output, assets, hosted, {vars,aliases}, hostEntry) {
  const importPath=path=>modulePath(output,path);
  const projectWorker=importPath(resolve(hosted,'worker.mjs'));
  const appAssets=importPath(resolve(hosted,'worker-app-assets.mjs'));
  const legacyWorker=importPath(local.module);
  // Extend only the class hosted by this Worker. External review services
  // continue to support their existing invitation protocol.
  const rooms=local.config.durable_objects?.bindings?.find(entry=>entry.name===aliases.REVIEW_ROOMS);
  const localRooms=rooms && (!rooms.script_name || rooms.script_name===local.config.name);
  const presence=localRooms ? [
    'import {withProjectPresence} from '+importPath(resolve(hosted,'worker-presence.mjs'))+';',
    'import {'+rooms.class_name+' as LegacyRoom} from '+legacyWorker+';',
    'export class '+rooms.class_name+' extends withProjectPresence(LegacyRoom, '+JSON.stringify(rooms.name)+') {}',
  ] : [];
  await embedAssets(output,assets);
  await writeFile(resolve(output,'consolidated-worker.mjs'),[
    hostEntry ? 'import {createApplication} from '+importPath(hostEntry)+';' : 'import {createHostedWorker} from '+projectWorker+';',
    'import {createAppAssets} from '+appAssets+';',
    'import assets from "./consolidated-assets.mjs";',
    'import legacy from '+legacyWorker+';',
    'export * from '+legacyWorker+';',
    ...presence,
    'const appAssets = createAppAssets(assets);',
    'const vars = '+JSON.stringify(vars)+';',
    'const aliases = '+JSON.stringify(localRooms ? {...aliases,PROJECT_PRESENCE:rooms.name} : aliases)+';',
    'export default {',
    '  fetch(request, env, ctx) {',
    '    const bindings = Object.fromEntries(Object.entries(aliases).map(([key, binding]) => [key, env[binding]]));',
    '    const compatibilityFetch = (request, _env, ctx) => legacy.fetch(request, env, ctx);',
    // The optional wrapper can handle fork requests separately. Keep both the
    // legacy environment and the new routing bindings out of the core app.
    ...(hostEntry ? [
      '    const forkBindings = {};',
      '    if (env.FORK_BUILDS !== undefined) forkBindings.FORK_BUILDS = env.FORK_BUILDS;',
      '    if (env.FORK_HOSTS !== undefined) forkBindings.FORK_HOSTS = env.FORK_HOSTS;',
      '    const app = createApplication(compatibilityFetch, appAssets, forkBindings);',
    ] : [
      '    const app = createHostedWorker(compatibilityFetch, appAssets);',
    ]),
    // Raw bindings belong to the legacy handler. Only the selected profile
    // may enable optional onboarding services or rollout flags in the app.
    '    return app.fetch(request, {...vars, ...bindings}, ctx);',
    '  },',
    '};',
    '',
  ].join('\n'));
}

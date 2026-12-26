// Build the deployed app from this checkout. Only resource names and routing
// come from the operator's profile. Project content resides in project storage.
import {mkdir, readFile, writeFile, copyFile, cp, realpath, stat} from 'node:fs/promises';
import {resolve, relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {isWorkerCommand} from './worker-command.mjs';
import {build} from 'vite';
import {buildWorkspace} from './build-workspace.mjs';
import {policySettings} from './public-policies.mjs';
import {sampleApartment} from './public-model.mjs';
import {reviewNavigationStyles} from '../preview/review-navigation-styles.mjs';
import {keyboardHintStyles} from '../preview/keyboard-hint-styles.mjs';
import {previewTypography} from '../server/preview-typography-node.mjs';
import {validateWebhookOrigins} from '../server/mcp-event-webhooks.mjs';
import {loadLocalCompatibility, localWorkerConfig, modulePath, writeLocalWorker} from './build-local-compatibility.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const resourceName = /^[a-z0-9][a-z0-9-]{0,62}$/;
const className = /^[A-Za-z_$][\w$]*$/;
function check(value, regex, field) {
  if (typeof value!=='string' || !regex.test(value)) throw Error('Invalid deployment profile field '+field);
  return value;
}

export function workerConfig(profile, output=resolve(root,'dist/hosted')) {
  if (!profile || typeof profile !== 'object') throw Error('Supply a deployment profile.');
  const name=check(profile.name,resourceName,'name');
  const id=check(profile.projectId,/^[a-zA-Z0-9_-]{1,128}$/,'projectId');
  const binding=(spec, name) => ({
    name, class_name:check(spec?.className,className,name+'.className'), script_name:check(spec?.script,resourceName,name+'.script')
  });
  const bindings=[binding(profile.projectCoordinator,'PROJECTS')];
  const vars={PROJECT_ID:id};
  if(profile.projectTitle) vars.PROJECT_TITLE=check(profile.projectTitle,/^[^\x00-\x1f\x7f]{1,128}$/u,'projectTitle');
  if(profile.sessionDirectory) {
    bindings.push(binding(profile.sessionDirectory,'SESSION_DIRECTORY'));
    vars.SESSION_OBJECT=check(profile.sessionDirectory.objectName,/^[^\x00-\x1f\x7f]{1,256}$/u,'sessionDirectory.objectName');
  }
  if (profile.newProjectCoordinator) {
    if (!profile.homeDirectory) throw Error('A separate newProjectCoordinator requires homeDirectory.');
    bindings.push(binding(profile.newProjectCoordinator,'HOME_PROJECTS'));
  }
  if (profile.homeDirectory) {
    bindings.push(binding(profile.homeDirectory,'HOME_DIRECTORY'));
    vars.HOME_OBJECT = check(profile.homeDirectory.objectName, /^[^\x00-\x1f\x7f]{1,256}$/u,'homeDirectory.objectName');
    if (!profile.identityOrigin) throw Error('The home directory requires identityOrigin.');
    for (const flag of ['redirectHome', 'allowCreation']) {
      if (profile[flag] !== undefined && typeof profile[flag] !== 'boolean') throw Error(flag+' must be a boolean.');
    }
    vars.REDIRECT_HOME = profile.redirectHome ?? false;
    vars.ALLOW_CREATION = profile.allowCreation ?? false;
    if (profile.indexNowKey !== undefined)
      vars.INDEXNOW_KEY = check(profile.indexNowKey, /^[a-f0-9]{32}$/, 'indexNowKey');
    if (profile.googleVerificationFile !== undefined)
      vars.GOOGLE_VERIFICATION_FILE = check(profile.googleVerificationFile, /^google[a-f0-9]{16}\.html$/, 'googleVerificationFile');
    if (profile.openaiAppsChallenge !== undefined)
      vars.OPENAI_APPS_CHALLENGE = check(profile.openaiAppsChallenge, /^[^\s\p{Cc}]+$/u, 'openaiAppsChallenge');
  }
  if (profile.publicPolicies !== undefined) {
    if (!vars.REDIRECT_HOME) throw Error('Public policies require the public account site.');
    vars.PUBLIC_POLICIES = policySettings(profile.publicPolicies);
  }
  if (profile.designRequestProjects!==undefined) {
    if (!profile.homeDirectory || !Array.isArray(profile.designRequestProjects))
      throw Error('designRequestProjects requires the account directory and a list of project IDs.');
    vars.DESIGN_REQUEST_PROJECTS=profile.designRequestProjects.map(project=>check(project,/^[a-zA-Z0-9_-]{1,128}$/,'designRequestProjects'));
  }
  if (profile.mcpEventWebhookOrigins!==undefined) {
    if (!vars.DESIGN_REQUEST_PROJECTS?.length) throw Error('mcpEventWebhookOrigins requires designRequestProjects.');
    vars.MCP_EVENT_WEBHOOK_ORIGINS=validateWebhookOrigins(profile.mcpEventWebhookOrigins);
  }
  if (profile.originalConnector !== undefined) {
    if (!['legacy','scoped'].includes(profile.originalConnector)) throw Error('originalConnector must be legacy or scoped.');
    if (profile.originalConnector === 'legacy' && (!profile.homeDirectory || !profile.sessionDirectory))
      throw Error('The legacy originalConnector requires homeDirectory and sessionDirectory.');
    vars.ORIGINAL_CONNECTOR = profile.originalConnector;
  }
  if (profile.reviewRooms) {
    bindings.push(binding(profile.reviewRooms,'REVIEW_ROOMS'));
    const {originalOnly}=profile.reviewRooms;
    if (originalOnly !== undefined) {
      if (typeof originalOnly !== 'boolean') throw Error('reviewRooms.originalOnly must be a boolean.');
      vars.REVIEW_ROOMS_ORIGINAL_ONLY = originalOnly;
    }
  }
  if(profile.identityOrigin) {
    const origin=new URL(profile.identityOrigin);
    if((!profile.sessionDirectory && !profile.homeDirectory) || origin.protocol!=='https:' || origin.origin!==profile.identityOrigin)
      throw Error('identityOrigin requires the canonical HTTPS origin and its session directory.');
    vars.IDENTITY_ORIGIN=origin.origin;
  }
  if(profile.compatibilityWorker===name)throw Error('The compatibility service must be a different Worker.');
  const services = profile.compatibilityWorker?[{binding:'COMPATIBILITY',service:check(profile.compatibilityWorker,resourceName,'compatibilityWorker')}]:[];
  if (profile.browserRun!==undefined && typeof profile.browserRun!=='boolean')
    throw Error('browserRun must be a boolean.');
  if(profile.routes && !Array.isArray(profile.routes))throw Error('routes must be an array.');
  if(profile.workersDev!==undefined && typeof profile.workersDev!=='boolean')throw Error('workersDev must be a boolean.');
  return {
    name,main:relative(output,resolve(root,'hosted/worker.mjs')),compatibility_date:'2026-11-13',
    workers_dev:profile.workersDev??false,preview_urls:profile.previewUrls??false,routes:profile.routes??[],
    ...(profile.browserRun ? {browser:{binding:'BROWSER'}} : {}),
    assets:{directory:'./assets',binding:'APP_ASSETS',run_worker_first:true,html_handling:'none',not_found_handling:'none'},
    vars,durable_objects:{bindings},services,r2_buckets:[
      {binding:'PROJECT_ASSETS',bucket_name:check(profile.projectAssets,resourceName,'projectAssets')},
      {binding:'SOURCE_OUTPUTS',bucket_name:check(profile.sourceOutputs,resourceName,'sourceOutputs')}
    ]
  };
}

export async function buildWorker(profile, target=resolve(root,'dist/hosted'), {hostEntry}={}) {
  // Only the operator's explicit build option can load a trusted entry point.
  // Never resolve a module named by a project or by the deployment profile.
  if (hostEntry!==undefined) {
    hostEntry=await realpath(hostEntry);
    if (!(await stat(hostEntry)).isFile()) throw Error('The host entry must be a module file.');
  }
  await mkdir(target,{recursive:true});
  const output=await realpath(target);
  const local=await loadLocalCompatibility(profile);
  const appConfig=workerConfig(profile,output);
  const deployment=local ? localWorkerConfig(appConfig,local) : null;
  const assetDirectory=resolve(output,appConfig.assets.directory),app=resolve(assetDirectory,'app');
  await mkdir(app,{recursive:true});
  await build({root,configFile:false,envFile:false,publicDir:false,build:{
    outDir:app,emptyOutDir:true,lib:{entry:{'house-review':resolve(root,'hosted/browser.mjs'),onboarding:resolve(root,'hosted/onboarding.mjs'),
      'design-requests':resolve(root,'hosted/browser-design-requests.mjs'),public:resolve(root,'hosted/public.mjs')},
      formats:['es'],fileName:(_format,name)=>name+'.js'},
    rolldownOptions:{output:{chunkFileNames:'chunks/[name]-[hash].js'}},chunkSizeWarningLimit:1800
  }});
  // Browser Run loads the renderer in an isolated document without module URLs.
  await build({root,configFile:false,envDir:false,publicDir:false,build:{
    outDir:app,emptyOutDir:false,lib:{entry:resolve(root,'preview/render-page.mjs'),
      name:'TurnkeyRenderPage',formats:['iife'],fileName:()=>'render-page.js'},
    chunkSizeWarningLimit:1800,
  }});
  await cp(resolve(root,'preview/brand'),resolve(app,'brand'),{recursive:true});
  await copyFile(resolve(root,'preview/brand.css'),resolve(app,'brand.css'));
  const styles = await Promise.all(['browser.css','browser-share.css'].map(file => readFile(resolve(root,'hosted',file),'utf8')));
  await writeFile(resolve(app,'house.css'),styles.join('\n'));
  await copyFile(resolve(root,'hosted/private-view.js'),resolve(app,'private-view.js'));
  // Keep the original icon URL valid for cached public pages and bookmarks.
  await copyFile(resolve(app,'brand/icon-light.svg'),resolve(app,'turnkey.svg'));
  await writeFile(resolve(app,'review-navigation.css'),reviewNavigationStyles + keyboardHintStyles);
  await writeFile(resolve(app,'preview-typography.css'),previewTypography);
  await writeFile(resolve(app,'sample-apartment.json'),JSON.stringify(sampleApartment()));
  for (const file of ['public.css','public-guide.css','living-room.jpg','living-room-b.jpg']) {
    await copyFile(resolve(root,'hosted',file),resolve(app,file));
  }
  await copyFile(resolve(root,'preview/design-requests.css'),resolve(app,'design-requests.css'));
  await buildWorkspace(assetDirectory);
  if (local) await writeLocalWorker(local,output,assetDirectory,resolve(root,'hosted'),deployment,hostEntry);
  else if (hostEntry) {
    appConfig.main='application-worker.mjs';
    await writeFile(resolve(output,appConfig.main),[
      'import {createApplication} from '+modulePath(output,hostEntry)+';',
      'export default createApplication();',
      '',
    ].join('\n'));
  }
  const configPath=resolve(output,'wrangler.json');
  await writeFile(configPath,JSON.stringify(deployment?.config ?? appConfig,null,2)+'\n');
  return configPath;
}

if(isWorkerCommand(import.meta)) {
  const {values}=parseArgs({options:{profile:{type:'string'},output:{type:'string'},'host-entry':{type:'string'}}});
  const input=values.profile ? await readFile(values.profile,'utf8'):process.env.TURNKEY_DEPLOYMENT;
  if(!input)throw Error('Set the TURNKEY_DEPLOYMENT build variable or supply --profile /path/to/deployment.json.');
  const profile=JSON.parse(input);
  if (process.env.TURNKEY_DESIGN_REQUEST_PROJECTS)
    profile.designRequestProjects=JSON.parse(process.env.TURNKEY_DESIGN_REQUEST_PROJECTS);
  if (process.env.TURNKEY_MCP_EVENT_WEBHOOK_ORIGINS)
    profile.mcpEventWebhookOrigins=JSON.parse(process.env.TURNKEY_MCP_EVENT_WEBHOOK_ORIGINS);
  if (process.env.TURNKEY_INDEXNOW_KEY) profile.indexNowKey = process.env.TURNKEY_INDEXNOW_KEY;
  if (process.env.TURNKEY_GOOGLE_VERIFICATION_FILE) profile.googleVerificationFile = process.env.TURNKEY_GOOGLE_VERIFICATION_FILE;
  if (process.env.TURNKEY_PUBLIC_POLICIES) profile.publicPolicies = JSON.parse(process.env.TURNKEY_PUBLIC_POLICIES);
  if (process.env.TURNKEY_OPENAI_APPS_CHALLENGE) profile.openaiAppsChallenge = process.env.TURNKEY_OPENAI_APPS_CHALLENGE;
  console.log('Worker configuration written to '+await buildWorker(profile,values.output,{hostEntry:values['host-entry']}));
}

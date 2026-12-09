import {isDeepStrictEqual} from 'node:util';

function configuration(version) {
  const {bindings=[],script_runtime}=version.resources ?? {};
  return {runtime:script_runtime,bindings:[...bindings].sort((a,b)=>a.name.localeCompare(b.name))};
}

export async function deployRetainedWorker({name,code,commit,env}) {
  const account=env.CLOUDFLARE_ACCOUNT_ID, token=env.CLOUDFLARE_API_TOKEN;
  if (!/^[a-f0-9]{32}$/i.test(account ?? '') || !token)
    throw Error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN for the retained Worker.');
  const origin='https://api.cloudflare.com/client/v4/accounts/'+account+'/workers';
  const script='/scripts/'+encodeURIComponent(name);
  const versionDetails='/workers/'+encodeURIComponent(name)+'/versions/';
  async function api(path,init={}) {
    const response=await fetch(origin+path,{...init,headers:{...init.headers,Authorization:'Bearer '+token},
      redirect:'error',signal:AbortSignal.timeout(45_000)});
    const data=await response.json();
    if (!response.ok || !data.success)
      throw Error('Cloudflare '+(init.method??'GET')+' '+path+' failed ('+response.status+') with codes '+(data.errors??[]).map(error=>error.code).join(', ')+'.');
    return data.result;
  }
  async function activeVersion() {
    const {deployments:[current]}=await api(script+'/deployments');
    if (current?.versions.length!==1 || current.versions[0].percentage!==100)
      throw Error('Expected one active version of '+name+'.');
    return current.versions[0].version_id;
  }
  async function assetConfiguration(id) {
    const version=await api(versionDetails+id);
    const assets=version?.assets;
    if (!assets || typeof assets!=='object' || Array.isArray(assets))
      throw Error('Cloudflare version '+id+' did not report asset metadata.');
    const {config={}}=assets;
    if (!config || typeof config!=='object' || Array.isArray(config))
      throw Error('Cloudflare version '+id+' reported invalid asset routing configuration.');
    return {base_path:'/',html_handling:'auto-trailing-slash',not_found_handling:'none',run_worker_first:false,...config};
  }
  const [active,{items:[latest]}]=await Promise.all([activeVersion(),api(script+'/versions')]);
  if (latest?.id!==active) throw Error('The latest version must be active to retain its exact assets.');
  const baseline=await api(script+'/versions/'+active);
  const expected=configuration(baseline);
  if (!expected.bindings.some(({name,type})=>name==='ASSETS' && type==='assets'))
    throw Error('The active version has no assets to retain through its ASSETS binding.');
  if (!expected.runtime || typeof expected.runtime!=='object' || Array.isArray(expected.runtime))
    throw Error('Cloudflare version '+active+' did not report runtime settings.');
  const expectedAssetConfig=await assetConfiguration(active);
  const annotation=commit ? 'Git '+commit : 'Turnkey app';
  const metadata={main_module:'index.js',keep_assets:true,annotations:{'workers/message':annotation},
    bindings:expected.bindings.map(({name,type})=>({name,type:type==='assets'?'assets':'inherit'}))};
  for (const key of ['compatibility_date','compatibility_flags','usage_model','limits','placement','observability','cache_options']) {
    if (expected.runtime[key]!==undefined) metadata[key]=expected.runtime[key];
  }
  const form=new FormData();
  form.set('metadata',JSON.stringify(metadata));
  form.set('index.js',new Blob([code],{type:'application/javascript+module'}),'index.js');
  const upload=await api(script+'/versions',{method:'POST',body:form});
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(upload.id ?? ''))
    throw Error('Cloudflare did not report a valid version ID.');
  const [stored,current,storedAssetConfig]=await Promise.all([
    api(script+'/versions/'+upload.id),activeVersion(),assetConfiguration(upload.id),
  ]);
  if (current!==active || stored.number!==latest.number+1 || !isDeepStrictEqual(configuration(stored),expected) ||
      !isDeepStrictEqual(storedAssetConfig,expectedAssetConfig))
    throw Error('The inactive upload '+upload.id+' failed verification or a concurrent release intervened.');
  await api(script+'/deployments',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
    strategy:'percentage',versions:[{version_id:upload.id,percentage:100}],annotations:{'workers/message':annotation},
  })});
  if (await activeVersion()!==upload.id) throw Error('Check the active version before retrying '+upload.id+'.');
  return upload.id;
}

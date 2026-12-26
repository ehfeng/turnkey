import {logPerformance} from './performance-log.mjs';
import {publicProjection, publicGeometry} from '../hosted/worker-projection.mjs';
import {projectError,recordsOnly} from '../shared/project.mjs';
import {sha256Hex as digest} from '../shared/digest.mjs';

export const nativeRenderer = 'turnkey-native';
const encoder = new TextEncoder();

// The scene is the hosted viewer's input. Keep evidence, authoring data and
// credentials out of the render bucket even when the home is private.
function projectScene({model,design,catalog}) {
  return publicProjection({model,design,catalog});
}

export function validateNativePreview(state,retained) {
  if (!state.model?.rooms?.some(room=>room.polygonMm?.length)) {
    throw projectError(400,'missing_model','Include a measured room polygon in the initial model.');
  }
  let projection;
  try { projection=projectScene(state); }
  catch { throw projectError(400,'invalid_model','Supply renderable geometry and catalog assets.'); }
  // Older states can omit the catalog, but the viewer always receives one.
  // A missing renderer alias would fail model validation only after commit.
  const index=projection.scene.design.instances.findIndex(item=>!item.assetRevision);
  if (index!==-1) {
    const {id,assetRevision}=state.design.instances[index];
    throw projectError(400,'missing_catalog_asset','Select a retained catalog asset before placing furniture.',
      {instanceId:id,assetRevision,documentationTopic:'model'});
  }
  for (const hash of projection.hashes) {
    if (retained.info(hash)?.mimeType!=='application/json') {
      throw projectError(400,'missing_geometry','Use a registered Three.js geometry asset for the model.');
    }
  }
}

// A revision is immutable. Only the coordinator writes the output mapping,
// after every file and the digest-addressed manifest have been retained.
// An interrupted build leaves a native revision without a result. A new
// isolate has no live work for it, so the owner can immediately retry it.
export function createNativePreviews({store,sql,bucket,retained}) {
  const {projectId}=store;
  const prefix='turnkey-source/'+encodeURIComponent(projectId)+'/';
  const active=new Map();
  // Stored geometry never changes. Remember what this isolate has already
  // projected and uploaded so that moving a chair doesn't repeat the house.
  const uploaded=new Map();
  sql.exec(`CREATE TABLE IF NOT EXISTS project_native_previews(
    project TEXT NOT NULL,revision TEXT NOT NULL,output TEXT NOT NULL,PRIMARY KEY(project,revision))`);
  function output(revision) {
    return [...sql.exec('SELECT output FROM project_native_previews WHERE project=? AND revision=?',projectId,revision)][0]?.output;
  }
  function publish(revision,outputId) {
    sql.exec('INSERT OR REPLACE INTO project_native_previews VALUES (?,?,?)',projectId,revision,outputId);
  }
  async function render({id:revision,state,components,parentRevisionIds},repair,metrics) {
    // Records never enter the projection. A fast follow-up may arrive while
    // the parent's files are still being written. Only inherit complete output.
    const [parentId]=parentRevisionIds;
    if (!repair && parentId && recordsOnly(components,store.getRevision(parentId,{includeState:false}).components)) {
      if (active.has(parentId)) await active.get(parentId);
      const inherited=output(parentId);
      if (inherited) {
        metrics.inherited=true;
        metrics.stage='publish';
        return publish(revision,inherited);
      }
    }
    metrics.stage='projection';
    const {scene,hashes}=projectScene(state);
    metrics.stage='geometry';
    const files={};
    for (const hash of [...hashes].sort()) {
      if (repair || !uploaded.has(hash)) {
        const asset=await retained.get(hash);
        const geometry=publicGeometry(await new Response(asset.body).json());
        const bytes=encoder.encode(JSON.stringify(geometry));
        const key=await digest(bytes);
        await bucket.put(prefix+'files/'+key,bytes,{sha256:key});
        metrics.geometryUploads++;
        if (uploaded.size>=4096) uploaded.delete(uploaded.keys().next().value);
        uploaded.set(hash,key);
      } else metrics.geometryReused++;
      files['blobs/'+hash]=uploaded.get(hash);
    }
    metrics.stage='scene';
    const bytes=encoder.encode(JSON.stringify(scene));
    metrics.sceneBytes=bytes.byteLength;
    const sceneId=await digest(bytes);
    await bucket.put(prefix+'files/'+sceneId,bytes,{sha256:sceneId});
    files['scene.json']=sceneId;
    metrics.stage='manifest';
    const outputId=await digest(encoder.encode(JSON.stringify(files)));
    await bucket.put(prefix+'manifests/'+outputId,JSON.stringify({files}));
    metrics.stage='publish';
    publish(revision,outputId);
  }
  function build(revisionId,{repair=false}={}) {
    if (active.has(revisionId)) return active.get(revisionId);
    const revision=store.getRevision(revisionId);
    if (revision.state.viewer?.renderer!==nativeRenderer || (!repair && output(revisionId))) return;
    const started=performance.now();
    const metrics={outcome:'success',stage:'parent',repair:Boolean(repair),inherited:false,
      geometryUploads:0,geometryReused:0,sceneBytes:0};
    const task=render(revision,repair,metrics).catch(()=>{
      // Storage exceptions can contain private object names or credentials.
      metrics.outcome='error';
    }).finally(()=>{
      active.delete(revisionId);
      logPerformance('native_preview',started,metrics);
    });
    active.set(revisionId,task);
    return task;
  }
  function status(revisionId) {
    if (!revisionId) {
      const branches=store.listBranches();
      if (!branches.length) {
        const history=[...sql.exec('SELECT 1 FROM project_revisions WHERE project=? LIMIT 1',projectId)];
        return {state:history.length?'unavailable':'empty'};
      }
      revisionId=branches.find(row=>row.name===store.defaultBranch())?.headRevisionId;
    }
    if (!revisionId) return {state:'unavailable'};
    let state;
    try { state=store.getRevision(revisionId,{kinds:['source','viewer']}).state; }
    catch (error) { if (error.status===404) return {state:'unavailable'}; throw error; }
    if (state.source?.build?.outputId || output(revisionId)) return {state:'ready',revisionId};
    if (state.viewer?.renderer!==nativeRenderer) return {state:'unavailable',revisionId};
    return {state:active.has(revisionId)?'building':'failed',revisionId};
  }
  async function retry(revisionId) {
    if (revisionId && status(revisionId).state!=='unavailable') await build(revisionId,{repair:true});
    return status(revisionId);
  }
  return {build,output,status,retry,settle:()=>Promise.all(active.values())};
}

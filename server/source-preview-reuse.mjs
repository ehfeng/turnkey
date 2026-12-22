import {canonical} from '../shared/project.mjs';

const sha=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const encoder=new TextEncoder();
async function digest(text) {
  const bytes=await crypto.subtle.digest('SHA-256',encoder.encode(text));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}

// A single request may find the same inventory through the scene, the JPEG
// and the published revision. A failed verification applies to all three.
export function previewVerifier(verifyRetainedPreview) {
  if(typeof verifyRetainedPreview!=='function') return;
  const checks=new Map();
  return ({outputId,sceneFingerprint})=>{
    const key=JSON.stringify([outputId,sceneFingerprint]);
    if(!checks.has(key)) checks.set(key,Promise.resolve().then(()=>verifyRetainedPreview({outputId,sceneFingerprint})));
    return checks.get(key);
  };
}

// This is only an index into existing private draft results. No image bytes,
// access grants, review reports or strict validation receipts live here.
export function createPreviewReuse({sql,projectId,repositoryId,runtimeDigest,verifyRetainedPreview,previewInputScope,makeId}) {
  if(!sha(runtimeDigest)||typeof verifyRetainedPreview!=='function') return;
  try {
    sql.exec(`CREATE TABLE IF NOT EXISTS source_preview_reuse (
      project TEXT, signature TEXT, draft TEXT, version INTEGER, proof TEXT,
      PRIMARY KEY(project,signature))`);
  } catch {return;}
  const pending=new Map();

  return function forDraft({owner,draft,version,commit,state,draftRoomId,verify}) {
    let inputs;
    async function hashInputs() {
      // The same state can resolve different registered blobs over time.
      // A host unable to establish that scope must run a fresh preview.
      const snapshot=state();
      const scope=previewInputScope?.({state:snapshot,draftRoomId});
      if(previewInputScope && !Array.isArray(scope)) return;
      return digest(JSON.stringify(['preview-v1',projectId,owner,repositoryId,commit,runtimeDigest,snapshot,scope]));
    }
    function usable(result,scene) {
      if(result?.status!=='ready'||result.draftPreview!==true||result.strictValidated||
         result.runtimeDigest!==runtimeDigest||result.draftRoomId!==draftRoomId||
         !sha(result.outputId)||!sha(result.sceneFingerprint)||typeof result.viewerUrl!=='string'||!result.viewerUrl) return false;
      if(!scene) return !result.still;
      const image=result.still;
      return result.outputId===scene.outputId&&result.sceneFingerprint===scene.sceneFingerprint&&
        image?.mimeType==='image/jpeg'&&typeof image.data==='string'&&!!image.data&&
        Number.isSafeInteger(image.width)&&image.width>0&&Number.isSafeInteger(image.height)&&image.height>0;
    }
    async function read(signature,view,scene) {
      const [row]=sql.exec(`SELECT b.result,i.proof FROM source_preview_reuse i
        JOIN source_drafts d ON d.project=i.project AND d.id=i.draft
        JOIN source_builds b ON b.project=i.project AND b.draft=i.draft AND b.version=i.version
        WHERE i.project=? AND i.signature=? AND i.draft<>? AND d.owner=? AND b.view=?
        AND NOT EXISTS (SELECT 1 FROM source_reports r WHERE r.project=i.project AND r.draft=i.draft
          AND r.version=i.version AND json_extract(r.document,'$.rebuildMismatch')=1)`,
        projectId,signature,draft,owner,view);
      if(!row||await digest(signature+row.result)!==row.proof) return;
      const result=JSON.parse(row.result);
      if(!usable(result,scene)) return;
      const {outputId,sceneFingerprint}=result;
      if(await verify(result)!==true) return;

      // A camera match supplies only pixels. Keep the current scene's
      // diagnostics, and never transfer a strict receipt to another draft.
      const source=scene??result;
      const hit={status:'ready',draftPreview:true,outputId,sceneFingerprint,runtimeDigest,
        viewerUrl:result.viewerUrl,previewId:makeId(),draftVersion:version,
        profile:{reusedBuildFrom:'draft',...(scene?{reusedStill:true}:{})}};
      for(const field of ['draftRoomId','diagnostics','renderWarnings','roomFingerprints','sharedFingerprint','spatial']) {
        if(source[field]!==undefined) hit[field]=source[field];
      }
      if(source.profile?.geometry?.detail) {
        const {assets,sourceBytes,previewBytes}=source.profile.geometry.detail;
        hit.profile.geometry={detail:{assets,sourceBytes,previewBytes}};
      }
      if(scene) hit.still=result.still;
      sql.exec('INSERT OR IGNORE INTO source_builds VALUES(?,?,?,?,?)',projectId,draft,version,view,canonical(hit));
      return hit;
    }
    async function resolve(signature,view,run,scene) {
      const hit=await read(signature,view,scene).catch(()=>null);
      if(hit) return hit;
      const result=await run();
      if(usable(result,scene)) {
        try {
          const proof=await digest(signature+canonical(result));
          sql.exec('INSERT OR REPLACE INTO source_preview_reuse VALUES(?,?,?,?,?)',projectId,signature,draft,version,proof);
          sql.exec(`DELETE FROM source_preview_reuse WHERE rowid IN
            (SELECT rowid FROM source_preview_reuse WHERE project=? ORDER BY rowid DESC LIMIT -1 OFFSET 128)`,projectId);
        } catch { /* Indexing cannot invalidate a successful preview. */ }
      }
      return result;
    }
    return async function reuse(view,run,scene) {
      // Hash the exact serialized builder inputs. The existing view key
      // includes the camera, room draft scope, detail policy and runtime.
      inputs??=hashInputs().catch(()=>null);
      const key=await inputs;
      if(!key) return run();
      const signature=await digest(JSON.stringify([key,view])).catch(()=>null);
      if(!signature) return run();
      // A concurrent draft may finish first. Read its persisted result
      // through the same ownership and retention checks as any other hit.
      const prior=pending.get(signature);
      if(prior) await prior.catch(()=>{});
      const task=resolve(signature,view,run,scene);
      pending.set(signature,task);
      try{return await task;}
      finally{if(pending.get(signature)===task) pending.delete(signature);}
    };
  };
}

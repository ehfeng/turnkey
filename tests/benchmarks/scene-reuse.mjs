// node tests/benchmarks/scene-reuse.mjs [--drafts] [baseline checkout with dependencies]
// Time the coordinator, SQLite and QuickJS. Camera output and retained object
// storage are simulated. With --drafts and no baseline compare the same code
// with and without the host verifier that enables cross-draft reuse.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const drafts=process.argv.includes('--drafts');
const baseline=process.argv.slice(2).find(arg=>arg!=='--drafts');
const angles=drafts?[90,90,180]:[0,90,180];
const rooms=Array.from({length:4},(_,i)=>({id:'alcove-'+i,name:'Alcove '+i,levelId:'gallery',
  polygonMm:[[i*5000,0],[i*5000+4500,0],[i*5000+4500,4000],[i*5000,4000]]}));
const state={model:{schemaVersion:1,levels:[{id:'gallery',name:'Gallery',elevationMm:0}],rooms,walls:[],openings:[]},
  design:{schemaVersion:1,geometryRevision:'fixture',instances:[]}};
const source=Buffer.from(`export function buildRoom({THREE}) {
  const group=new THREE.Group();
  for(let i=0;i<12;i++) {
    const mesh=new THREE.Mesh(new THREE.SphereGeometry(.1,24,16),new THREE.MeshStandardMaterial());
    mesh.position.set(.2+i*.3,.1,-.5);
    group.add(mesh);
  }
  return group;
}`);
const read=path=>/^rooms\/alcove-\d\/model\/build\.mjs$/.test(path)?source:null;
const ctx={actor:'visitor'};
const store={projectId:'fixture',listBranches:()=>[{name:'main',headRevisionId:'base'}],
  getRevision:()=>({id:'base',completeness:'complete',state})};
const repository={id:'gallery',initialCommit:'1'.repeat(40)};

async function target(root,verify=true) {
  const load=name=>import(pathToFileURL(join(root,'server',name+'.mjs')));
  const {createSourceWorkingCopies}=await load('source-working-copies');
  const {compileSourceScene,digest}=await load('authoring-scene');
  return async()=>{
    const db=new DatabaseSync(':memory:');
    const outputs=new Map(),runtimeDigest='a'.repeat(64);
    let compiles=0,renders=0;
    function renderStill({orbitDeg}) {
      renders++;
      return {mimeType:'image/jpeg',width:640,height:480,data:Buffer.from('fixture:'+orbitDeg).toString('base64')};
    }
    try {
      const copies=createSourceWorkingCopies({store,repository,sql:{exec:(q,...params)=>db.prepare(q).all(...params)},
        transaction:fn=>fn(),shareUnrenderedPreviews:true,renderStill,runtimeDigest,
        ...(drafts && verify?{verifyRetainedPreview:async({outputId,sceneFingerprint})=>outputs.get(outputId)===sceneFingerprint}:{}),
        async build({state,view,draftPreview}) {
          compiles++;
          const scene=await compileSourceScene({state,read,draftPreview});
          assert.equal(scene.strictValidated,true);
          for(const [key,bytes] of scene.blobs) assert.equal(digest(bytes),key);
          const outputId=digest(JSON.stringify([scene.state,[...scene.blobs.keys()]]));
          const sceneFingerprint=digest(JSON.stringify(scene.state));
          outputs.set(outputId,sceneFingerprint);
          return {status:'ready',strictValidated:true,outputId,sceneFingerprint,runtimeDigest,viewerUrl:'/fixture/'+outputId,
            ...(view.includeStill?{still:renderStill(view)}:{})};
        }});
      const open=i=>copies.open({branch:'main',fromRevisionId:'base',operationId:'open-'+i},ctx);
      const first=await open(0);
      const start=performance.now(),results=[];
      for(const [i,orbitDeg] of angles.entries()) {
        const {workingCopyId,draftVersion}=drafts && i ? await open(i) : first;
        const view={includeStill:true,roomId:rooms[0].id,orbitDeg};
        const {outputId,viewerUrl,still}=await copies.preview({workingCopyId,draftVersion,view},ctx);
        results.push({outputId,viewerUrl,still});
      }
      const elapsedMs=performance.now()-start;
      assert.ok(renders===3 || (drafts && renders===2));
      assert.equal(new Set(results.map(row=>row.outputId)).size,1);
      assert.equal(new Set(results.map(row=>row.still.data)).size,new Set(angles).size);
      return {results,elapsedMs,compiles,renders};
    } finally {db.close();}
  };
}

const targets={};
const root=fileURLToPath(new URL('../../',import.meta.url));
if(baseline) targets.before=await target(resolve(baseline));
else if(drafts) targets.before=await target(root,false);
targets.after=await target(root);
const times={};
let reference;
const report={node:process.version,rooms:rooms.length,views:angles.length,drafts:drafts?angles.length:1,
  angles,renderer:'simulated',retainedStorage:'simulated'};
for(let run=0;run<=5;run++) {
  const order=Object.keys(targets);
  for(const name of run%2?order.reverse():order) {
    const {results,elapsedMs,compiles,renders}=await targets[name]();
    reference??=results;
    assert.deepEqual(results,reference);
    if(name==='after') {
      assert.equal(compiles,1);
      assert.equal(renders,drafts?2:3);
    } else if(!baseline) {
      assert.equal(compiles,3);
      assert.equal(renders,3);
    }
    if(run) (times[name]??=[]).push(elapsedMs);
    report[name]={compiles,renders};
  }
}
for(const [name,values] of Object.entries(times)) report[name].medianMs=Math.round(values.sort((a,b)=>a-b)[2]);
console.log(JSON.stringify(report,null,2));

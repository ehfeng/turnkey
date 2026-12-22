// node tests/benchmarks/scene-reuse.mjs [baseline checkout with dependencies]
// Run the actual coordinator, SQLite cache and QuickJS compilation. Simulate
// just the camera output to exclude Chromium, network and storage variance.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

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

async function target(root) {
  const load=name=>import(pathToFileURL(join(root,'server',name+'.mjs')));
  const {createSourceWorkingCopies}=await load('source-working-copies');
  const {compileSourceScene,digest}=await load('authoring-scene');
  return async()=>{
    const db=new DatabaseSync(':memory:');
    let compiles=0,renders=0;
    function renderStill({orbitDeg}) {
      renders++;
      return {mimeType:'image/jpeg',width:640,height:480,data:Buffer.from('fixture:'+orbitDeg).toString('base64')};
    }
    try {
      const copies=createSourceWorkingCopies({store,repository,sql:{exec:(q,...params)=>db.prepare(q).all(...params)},
        transaction:fn=>fn(),shareUnrenderedPreviews:true,renderStill,
        async build({state,view,draftPreview}) {
          compiles++;
          const scene=await compileSourceScene({state,read,draftPreview});
          assert.equal(scene.strictValidated,true);
          for(const [key,bytes] of scene.blobs) assert.equal(digest(bytes),key);
          const outputId=digest(JSON.stringify([scene.state,[...scene.blobs.keys()]]));
          return {status:'ready',strictValidated:true,outputId,viewerUrl:'/fixture/'+outputId,
            ...(view.includeStill?{still:renderStill(view)}:{})};
        }});
      const {workingCopyId,draftVersion}=await copies.open({branch:'main',fromRevisionId:'base',operationId:'open'},ctx);
      const start=performance.now(),results=[];
      for(const orbitDeg of [0,90,180]) {
        const view={includeStill:true,roomId:rooms[0].id,orbitDeg};
        const {outputId,viewerUrl,still}=await copies.preview({workingCopyId,draftVersion,view},ctx);
        results.push({outputId,viewerUrl,still});
      }
      const elapsedMs=performance.now()-start;
      assert.equal(renders,3);
      assert.equal(new Set(results.map(row=>row.outputId)).size,1);
      assert.equal(new Set(results.map(row=>row.still.data)).size,3);
      return {results,elapsedMs,compiles,renders};
    } finally {db.close();}
  };
}

const targets={};
if(process.argv[2]) targets.before=await target(resolve(process.argv[2]));
targets.after=await target(fileURLToPath(new URL('../../',import.meta.url)));
const times={};
let reference;
const report={node:process.version,rooms:rooms.length,views:3,renderer:'simulated'};
for(let run=0;run<=5;run++) {
  const order=Object.keys(targets);
  for(const name of run%2?order.reverse():order) {
    const {results,elapsedMs,compiles,renders}=await targets[name]();
    reference??=results;
    assert.deepEqual(results,reference);
    if(name==='after') assert.equal(compiles,1);
    if(run) (times[name]??=[]).push(elapsedMs);
    report[name]={compiles,renders};
  }
}
for(const [name,values] of Object.entries(times)) report[name].medianMs=Math.round(values.sort((a,b)=>a-b)[2]);
console.log(JSON.stringify(report,null,2));

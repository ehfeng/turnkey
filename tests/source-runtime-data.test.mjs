import assert from 'node:assert/strict';
import test from 'node:test';
import {runSourceBuilders} from '../server/authoring-runtime.mjs';

const job=(id,document,path='studio/part.mjs')=>({path,method:'editRetainedPart',retained:{id,document}});

test('retained inputs stay independent, modules initialize in order and output sees final state',async()=>{
  const document={object:{name:'Río 🌿\u0000\u2028'},values:[-0,1e-10,1.25,2**40,Number.MAX_SAFE_INTEGER]};
  const jobs=Array.from({length:12},(_,i)=>job(String(i),document,i%2?'studio/east.mjs':'studio/west.mjs'));
  const profile=[];
  const result=await runSourceBuilders({jobs,state:{ids:[]},onProfile:event=>profile.push(event),
    read:path=>Buffer.from(`
      if('__turnkeyBuildProgress' in globalThis || '__turnkeyBuildInputs' in globalThis) throw Error('Leaked bridge');
      globalThis.order=(globalThis.order??'')+${JSON.stringify(path)};
      export function editRetainedPart({state,partId,document}) {
        if(!Array.isArray(document.values)||document.values.length!==5) throw Error('Shared input');
        document.values.push(state.ids.length);
        state.ids.push(partId);
        document.toJSON=key=>({key,order,documentName:document.object.name,values:document.values,ids:state.ids});
        return document;
      }`)});
  const expected=jobs.map(({retained:{id}},index)=>({key:id,order:'studio/west.mjsstudio/east.mjs',
    documentName:document.object.name,values:[0,...document.values.slice(1),index],ids:jobs.map(j=>j.retained.id)}));
  assert.deepEqual(result,expected);
  assert.equal(profile.find(event=>event.outputBytes)?.outputBytes,Buffer.byteLength(JSON.stringify(expected)));
  assert.equal(document.values.length,5);
  assert.equal(profile.find(event=>event.jobBytes).jobBytes,Buffer.byteLength(JSON.stringify(jobs)));
  assert.deepEqual(profile.filter(e=>e.type==='builder' && e.status==='completed').map(e=>e.inputBytes),
    jobs.map(value=>Buffer.byteLength(JSON.stringify(value))));
});

test('project code cannot import the private serializer and failed serialization returns no partial results',async()=>{
  const jobs=[job('a',{object:{}}),job('b',{object:{}})];
  const run=source=>runSourceBuilders({jobs,state:{},read:()=>Buffer.from(source)});
  await assert.rejects(run("import 'turnkey:build-diagnostics';"),/Unavailable source module|Unresolved project dependency/);
  await assert.rejects(run(`export function editRetainedPart({document,partId}) {
    if(partId==='b') document.toJSON=()=>{throw Error('invalid second document')};
    return document;
  }`),/invalid second document/);
  assert.deepEqual(await run('export function editRetainedPart({document}) { return document; }'),[{object:{}},{object:{}}]);
});

test('64 retained numeric geometry jobs round-trip byte for byte through VM teardown',async()=>{
  const coordinates=Array.from({length:49152},(_,i)=>Number(((i%5000-2500)*.00197321).toFixed(9)));
  const indices=Array.from({length:24576},(_,i)=>i);
  const jobs=Array.from({length:64},(_,i)=>job('studio-part-'+i,{
    object:{type:'Group',name:'part-'+i},
    geometries:[{type:'BufferGeometry',data:{attributes:{position:{array:coordinates}},index:{array:indices}}}]
  },'studio/retained.mjs'));
  const state={notes:Array.from({length:16000},(_,i)=>'Synthetic studio fixture '+i+' '+'a'.repeat(87))};
  const result=await runSourceBuilders({jobs,state,read:()=>Buffer.from(
    "export function editRetainedPart({document,state}) { if (state.notes.length!==16000) throw Error('State shape'); return document; }")});
  assert.equal(result.length,jobs.length);
  for(const [i,{retained}] of jobs.entries()) assert.equal(JSON.stringify(result[i]),JSON.stringify(retained.document));
});

test('serialization observes exactly the microtasks preceding the original result reaction',async()=>{
  const jobs=[job('a',{object:{}})];
  const result=await runSourceBuilders({jobs,state:{},read:()=>Buffer.from(`
    const OriginalPromise=Promise;
    globalThis.Promise=class {constructor(){throw Error("Unexpected replacement promise")}};
    export function editRetainedPart({document}) {
      OriginalPromise.resolve()
        .then(()=>{document.step=1})
        .then(()=>{document.step=2})
        .then(()=>{document.step=3});
      return document;
    }`)});
  assert.deepEqual(result,[{object:{},step:2}]);
});

test('a throwing or permanently pending builder never begins output serialization',async()=>{
  for(const [source,message] of [
    ['throw Error("broken module")',/broken module/],
    ['export function editRetainedPart(){throw Error("broken builder")}',/broken builder/],
    ['export function editRetainedPart(){return new Promise(()=>{})}',/unavailable external resource/]
  ]) {
    const events=[];
    await assert.rejects(runSourceBuilders({jobs:[job('a',{object:{}})],state:{},read:()=>Buffer.from(source),
      onProfile:event=>events.push(event)}),message);
    assert.ok(!events.some(event=>event.stage==='Serialize builder output'));
  }
});

test('a skewed 64-mesh batch keeps Unicode geometry out of the driver and preserves exact bytes',async()=>{
  const mesh=(i,n)=>job(String(i),{object:{name:'Kiln 🌿 '+i},
    positions:Array.from({length:n},(_,j)=>Number((((i+j)%5000-2500)*.00197321).toFixed(9))),
    indices:Array.from({length:n/2},(_,j)=>j)});
  const jobs=Array.from({length:64},(_,i)=>mesh(i,[1460596,724000,76000][i]??1960));
  const profile=[];
  const result=await runSourceBuilders({jobs,state:{},onProfile:event=>profile.push(event),read:()=>Buffer.from(
    'export function editRetainedPart({document}) { return document; }')});
  const {jobBytes,programBytes}=profile.find(event=>event.programBytes);
  assert.ok(programBytes<10_000 && jobBytes>34_000_000);
  assert.equal(jobBytes,Buffer.byteLength(JSON.stringify(jobs)));
  assert.equal(profile.find(event=>event.outputBytes).outputBytes,Buffer.byteLength(JSON.stringify(result)));
  assert.equal(result.length,jobs.length);
  for(const [i,{retained}] of jobs.entries()) assert.equal(JSON.stringify(result[i]),JSON.stringify(retained.document));
});

test('only state uses the project JSON parser, after module initialization',async()=>{
  const state={notes:'雪'.repeat(20000)};
  const jobs=[job('kiln',{object:{name:'Untouched'}})];
  const profile=[];
  const result=await runSourceBuilders({jobs,state,onProfile:event=>profile.push(event),read:()=>Buffer.from(`
    const parse=JSON.parse;
    let calls=0;
    JSON.parse=text=>{
      if(++calls!==1) throw Error('Private job data reached project parser');
      return {...parse(text),initialized:true};
    };
    export function editRetainedPart({state,document}) {
      if(!state.initialized || state.notes.length!==20000) throw Error('State was parsed early');
      return document;
    }`)});
  assert.deepEqual(result,[jobs[0].retained.document]);
  const {stateBytes,programBytes}=profile.find(event=>event.stateBytes);
  assert.equal(stateBytes,Buffer.byteLength(JSON.stringify(state)));
  assert.ok(programBytes<10_000);
});

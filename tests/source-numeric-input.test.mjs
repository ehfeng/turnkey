import assert from 'node:assert/strict';
import test from 'node:test';
import {endianness} from 'node:os';
import {runSourceBuilders} from '../server/authoring-runtime.mjs';

const binaryBytes=size=>endianness()==='LE'?size:undefined;
const path='atelier/part.mjs';
const job=(document,id='east')=>({path,method:'editRetainedPart',retained:{kind:'mesh',id,document}});
const mesh=attributes=>({object:{name:'Atrium 🌿'},geometries:[{type:'BufferGeometry',data:{attributes}}]});
const unchanged='export function editRetainedPart({document}) { return document; }';
async function run(jobs,source=unchanged,options={}) {
  const events=[];
  const documents=await runSourceBuilders({jobs,state:{},read:()=>Buffer.from(source),
    onProfile:event=>events.push(event),...options});
  const inputs=events.find(e=>e.stage==='Serialize builder inputs' && e.status==='completed');
  assert.equal(inputs.jobBytes,Buffer.byteLength(JSON.stringify(jobs)));
  assert.deepEqual(events.filter(e=>e.type==='builder' && e.status==='completed').map(e=>e.inputBytes),
    jobs.map(value=>Buffer.byteLength(JSON.stringify(value))));
  return {documents,inputs};
}

test('binary attribute inputs agree with ordinary QuickJS JSON parsing over mixed IEEE-754 values',async()=>{
  const values=[-0,0,Number.MIN_VALUE,Number.MAX_VALUE,1e-308,1e-20,1e23,Number.EPSILON,
    2**31,2**32-1,Number.MAX_SAFE_INTEGER,2**53,1/3,Math.PI];
  // Deterministic bit patterns include subnormals, signed integers and large exponents.
  const bits=new DataView(new ArrayBuffer(8));
  let seed=123;
  const next=()=>seed=(Math.imul(1664525,seed)+1013904223)>>>0;
  while(values.length<65538) {
    bits.setUint32(0,next());
    bits.setUint32(4,next());
    const number=bits.getFloat64(0);
    if(Number.isFinite(number)) values.push(number);
  }
  const jobs=[job(mesh({position:{itemSize:3,array:values,normalized:false},reference:{array:values}}))];
  const source=`export function editRetainedPart({document}) {
    const {position,reference}=document.geometries[0].data.attributes;
    const values=position.array;
    if(!Array.isArray(values) || Object.getPrototypeOf(values)!==Array.prototype ||
      Object.keys(position).join()!=='itemSize,array,normalized' || Object.is(values[0],-0))
      throw Error('Changed input shape');
    for(let i=0;i<values.length;i++) if(!Object.is(values[i],reference.array[i]))
      throw Error('Different parsed number at '+i);
    return document;
  }`;
  const baseline=await run(jobs,source);
  const fast=await run(jobs,source,{numericInputs:true});
  assert.equal(baseline.inputs.numericInputBytes,undefined);
  assert.equal(fast.inputs.numericInputBytes,binaryBytes(values.length*8));
  assert.ok(JSON.stringify(fast.documents)===JSON.stringify(baseline.documents));
});

test('shared documents and repeated attributes remain independent even if the builder changes global constructors',async()=>{
  const values=Array.from({length:4200},(_,i)=>i/19);
  const document=mesh({position:{array:values},normal:{array:values},color:{array:values}});
  const jobs=[job(document),job(document,'west'),job(structuredClone(document),'north')];
  const source=`
    const from=Array.from;
    Array.from=function(v,...rest) {
      if(v instanceof Float64Array && v.length>=4096) throw Error('Exposed binary data');
      return from.call(this,v,...rest);
    };
    if('__turnkeyBuildInputs' in globalThis) throw Error('Leaked input');
    export function editRetainedPart({document,partId}) {
      const {position,normal,color}=document.geometries[0].data.attributes;
      if(position.array[1]!==1/19 || normal.array[1]!==1/19 || color.array[1]!==1/19)
        throw Error('Leaked previous mutation');
      const d=Object.getOwnPropertyDescriptor(position,'array');
      if(d.get || !d.configurable || !d.enumerable || !d.writable) throw Error('Unexpected getter');
      position.array[1]=partId.length;
      normal.array.splice(2,1,42);
      delete color.array[3];
      Object.freeze(color.array);
      document.toJSON=()=>({position,normal,color});
      return document;
    }`;
  const fast=await run(jobs,source,{numericInputs:true});
  assert.deepEqual(fast.documents,(await run(jobs,source)).documents);
  assert.equal(fast.inputs.numericInputBytes,binaryBytes(2*3*values.length*8));
  assert.equal(values[1],1/19);
});

test('short, unsupported, sparse and nonnumeric attributes retain JSON behavior',async()=>{
  const values=Array(4200).fill(2);
  const holes=values.slice();
  delete holes[1];
  const document=mesh({position:{array:holes},normal:{array:[Infinity,...values]},color:{array:['2',...values]}});
  document.geometries.push({type:'Other',data:{attributes:{position:{array:values}}}},
    {type:'BufferGeometry',data:{attributes:{position:{array:[-0]},normal:{array:{length:{toString:0}}}}}});
  const jobs=[job(document)];
  const fast=await run(jobs,unchanged,{numericInputs:true});
  assert.equal(fast.inputs.numericInputBytes,undefined);
  assert.deepEqual(fast.documents,(await run(jobs)).documents);
  const shortIntegers=await run([job(mesh({position:{array:values}}))],unchanged,{numericInputs:true});
  assert.equal(shortIntegers.inputs.numericInputBytes,undefined);
});

test('isolated numeric transfers preserve the seeded VM and isolation checks',async()=>{
  const jobs=[job(mesh({position:{array:Array(4800).fill(.757575757575)}}))];
  const isolated={state:undefined,isolation:{allowedPaths:new Set([path]),math:true}};
  const source=unchanged.replace('return document;','document.object.n=Math.random(); return document;');
  const fast=await run(jobs,source,{...isolated,numericInputs:true});
  assert.equal(fast.inputs.numericInputBytes,binaryBytes(4800*8));
  assert.deepEqual(fast.documents,(await run(jobs,source,isolated)).documents);
  await assert.rejects(run(jobs,source.replace('Math.random()','Date.now()'),{...isolated,numericInputs:true}),
    {kind:'source_incremental_boundary'});
});

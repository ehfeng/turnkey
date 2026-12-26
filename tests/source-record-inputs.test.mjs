import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dependencies} from '../server/authoring-retained.mjs';
import {recordsIndependent} from '../server/source-record-inputs.mjs';
import {createCloudflareSourceHost} from '../server/source-cloudflare.mjs';

const previousRecords={measurements:[{id:'sill',normalizedMm:500},{id:'desk',normalizedMm:950}]};
const records=structuredClone(previousRecords);
records.measurements[1].normalizedMm=970;
const path='alcove.mjs';
function check(code,extra={},options={}) {
  const manifest={rooms:{alcove:{path}},...options};
  const files={'turnkey.source.json':JSON.stringify(manifest),[path]:code,...extra};
  return recordsIndependent({state:{model:{rooms:[{id:'alcove'}]},records},previousRecords,
    read:key=>files[key] ? Buffer.from(files[key]) : null});
}

test('direct builder inputs distinguish unchanged values from changed measurements',async()=>{
  for (const expression of ['s.model.rooms','s.records.measurements[0].normalizedMm',"s['records'].measurements[0]"]) {
    assert.equal(await check('export function buildRoom({state:s}) {return '+expression+'}'),true,expression);
  }
  for (const expression of ['s','s.records','s.records.measurements[1]','s?.records?.measurements?.[1]?.normalizedMm',
    's[key]','s.records.measurements[index]','lookup(s.records.measurements)','JSON.stringify(s)','arguments[0]']) {
    assert.equal(await check('export function buildRoom({state:s}) {return '+expression+'}'),false,expression);
  }
  const builder='export const buildRoom=({THREE})=>new THREE.Group()';
  assert.equal(await check(builder,{}, {runtime:'browser'}),true);
  assert.equal(await check(builder,{}, {imports:{['project/'+path]:'redirect.mjs'}}),false);
});

test('room template defaults are independent while computed defaults still require a build',async()=>{
  const template=readFileSync(new URL('../templates/room/model/build.mjs',import.meta.url));
  assert.equal(await check(template),true);
  assert.equal(await check('export function buildRoom({state:s=null}) {return s.records.measurements[1]}'),false);
  assert.equal(await check('export function buildRoom({state, size=state.records.measurements[1]}) {return size}'),false);
  assert.equal(await check('export function buildRoom({size=arguments[0].state.records}) {return size}'),false);
});

test('inspection reads shared imports once and normal dependency walks release syntax trees',async()=>{
  const files={
    'turnkey.source.json':JSON.stringify({rooms:{alcove:{path},office:{path:'office.mjs'}}}),
    [path]:'import "./shared.mjs"; export function buildRoom({THREE}) {return new THREE.Group()}',
    'office.mjs':'import "./shared.mjs"; export function buildRoom({THREE}) {return new THREE.Group()}',
    'shared.mjs':'export const height=0.9;',
  };
  const reads=new Map();
  const read=key=>{
    reads.set(key,(reads.get(key)??0)+1);
    return files[key] ? Buffer.from(files[key]) : null;
  };
  assert.equal(await recordsIndependent({state:{model:{rooms:[{id:'alcove'},{id:'office'}]},records},
    previousRecords,read}),true);
  for (const key of Object.keys(files)) assert.equal(reads.get(key),1,key);
  const cache=new Map();
  dependencies(path,read,{},cache);
  assert.ok([...cache.values()].every(row=>!Object.hasOwn(row,'tree')));
  assert.equal(await check(files[path],{'shared.mjs':Buffer.from([47,47,255])}),false);
});

test('ambiguous access and module side effects require the compiler',async()=>{
  for (const code of [
    'export function buildRoom(opts){return opts.state}',
    'export function buildRoom({...args}){return args}',
    'export function buildRoom({state:{records}}){return records}',
    'export function buildRoom(){return arguments[0]}',
    'export function buildRoom(){} buildRoom=options=>options.state;',
    'export {buildRoom} from "./helper.mjs"',
    'import "./helper.mjs"; export function buildRoom({THREE}) {return new THREE.Group()}',
  ]) assert.equal(await check(code,{'helper.mjs':'const original=JSON.parse; JSON.parse=value=>original(value);'}),false,code);
});

test('only selected retained entries can make a record change affect geometry',async()=>{
  const hash='e'.repeat(64);
  const state={records,catalog:{assets:[{id:'desk',sha256:hash}]},model:{rooms:[]},
    importProvenance:{sourceBindings:{version:1,baselineCommit:'c'.repeat(40),
      parts:[{id:'desk',kind:'asset',path,baselineSha256:hash}]}}};
  let code='export function editRetainedPart({state,document}) {document.width=state.records.measurements[1].normalizedMm;return document}';
  const inspect=changed=>recordsIndependent({state,previousRecords,changedPathsSince:()=>changed,
    read:key=>key===path?Buffer.from(code):null});
  assert.equal(await inspect([]),true);
  assert.equal(await inspect([path]),false);
  code='const scale=1/25.4; const spans=[1,2].map(i=>scale*i); const ids=new Set(["a"]); export function editRetainedPart({document}) {return document}';
  assert.equal(await inspect([path]),true);
});

test('hosted inspection binds a read-only proof to the pinned commit and compiler',async()=>{
  const commit='c'.repeat(40),runtimeDigest='d'.repeat(64);
  let response={commit,runtimeDigest,independent:true},revoked=0;
  const repo={info:async()=>({id:'chalet',remote:'https://example.invalid/chalet'}),
    async createToken(scope){assert.equal(scope,'read');return {id:'read',plaintext:'fixture'};},
    async revokeToken(id){assert.equal(id,'read');revoked++;}};
  const host=createCloudflareSourceHost({projectId:'chalet',id:'chalet',name:'chalet',initialCommit:commit,runtimeDigest,
    artifacts:{get:async()=>repo},bucket:{put(){}},retained:{get(){}},previewOrigin:'https://preview.invalid',previewSecret:'p'.repeat(48),
    compute:{async fetch(req) {
      assert.equal(new URL(req.url).pathname,'/git');
      const {operation,args}=await req.json();
      assert.equal(operation,'inspectRecords');
      assert.equal(args.base,commit);
      assert.deepEqual(args.state,{source:{commit},records});
      assert.deepEqual(args.previousRecords,previousRecords);
      return Response.json(response);
    }}});
  const extensions={'studio.lights':{schemaVersion:1,dependsOn:[],data:{note:'private'}}};
  const inspect=()=>host.repository.recordsIndependent({source:{commit},records,extensions},previousRecords);
  assert.equal(await inspect(),true);
  response={...response,commit:'e'.repeat(40)};
  assert.equal(await inspect(),false);
  response={...response,commit,runtimeDigest:'a'.repeat(64)};
  assert.equal(await inspect(),false);
  assert.equal(revoked,3);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createArtifactsSourceRepository} from '../server/source-artifacts.mjs';
import {searchSourceFiles} from '../server/source-search.mjs';

test('hosted search bounds repository calls per page and skips large and binary blobs', async () => {
  // Workers binding contract: readTree returns immediate children, readFile returns Blob|null.
  // https://developers.cloudflare.com/artifacts/api/workers-binding/#readfileargs
  const commit='4'.repeat(40), tree='8'.repeat(40);
  const rows=new Map(Array.from({length:20},(_,i)=>['file-'+(10+i),new Blob(['no match'])]));
  const oversized=new Blob([new Uint8Array(1024*1024+1)]);
  oversized.arrayBuffer=()=>assert.fail('An oversized blob must stay outside the search worker.');
  rows.set('large',oversized);
  // https://developers.cloudflare.com/artifacts/guides/local-development/#limits
  const providerLimit=Object.assign(new Error('File exceeds provider limit'),{code:'MEMORY_LIMIT'});
  rows.set('legacy-large',providerLimit);
  rows.set('binary',new Blob([new Uint8Array([255,0,1])]));
  rows.set('non-utf8',new Blob([new Uint8Array([255])]));
  rows.set('z-result',new Blob(['needle']));
  let operations=0;
  const repo={
    async info() { operations++; return {id:'woods'}; },
    async readCommit(ref) { operations++; assert.equal(ref,commit); return {treeHash:tree}; },
    async readTree(hash) {
      operations++;
      assert.equal(hash,tree);
      return [...rows.keys()].map(name=>({type:'blob',name,mode:'100644',hash:'a'.repeat(40)}));
    },
    async readFile({ref,path}) {
      operations++;
      assert.equal(ref,commit);
      const file=rows.get(path);
      if (file instanceof Error) throw file;
      return file??null;
    }
  };
  const repository=createArtifactsSourceRepository({id:'woods',name:'woods',initialCommit:commit,git:()=>assert.fail(),artifacts:{
    async get() { operations++; return repo; }
  }});
  await assert.rejects(repository.read(commit,'legacy-large'),{code:'MEMORY_LIMIT'});
  operations=0;
  const input={workingCopyId:'draft',draftVersion:0,query:'needle'};
  const first=await searchSourceFiles(repository,commit,input);
  assert.deepEqual(first.matches,[]);
  assert.ok(first.nextCursor);
  assert.equal(operations,18); // one get, info, readCommit, readTree, then 14 files
  operations=0;
  const second=await searchSourceFiles(repository,commit,{...input,cursor:first.nextCursor});
  assert.deepEqual(second.matches,[{path:'z-result',line:1,column:1,excerpt:'needle'}]);
  assert.equal(second.nextCursor,null);
  assert.equal(first.skipped.oversized+second.skipped.oversized,2);
  assert.equal(first.skipped.binary+second.skipped.binary,2);
  assert.equal(operations,15);
});

test('a hosted search reuses shared trees only within a checked repository session',async()=>{
  const commit='4'.repeat(40),trees=[],scanned=[];
  let id='fern',opens=0,disposed=0;
  const branch=name=>({type:'tree',name,hash:name});
  const contents={root:[branch('design')],design:[branch('chamber'),branch('workshop')]};
  const repo={
    info:()=>({id}),
    readCommit(ref){assert.equal(ref,commit);return {treeHash:'root'};},
    readTree(hash){
      trees.push(hash);
      return contents[hash]??[{type:'blob',mode:'100644',name:'plan.mjs',hash:'9'.repeat(40)}];
    },
    readFile({ref,path}){assert.equal(ref,commit);scanned.push(path);return new Blob(['arch']);},
    [Symbol.dispose](){disposed++;}
  };
  const repository=createArtifactsSourceRepository({id,name:id,initialCommit:commit,git:assert.fail,artifacts:{
    get(){opens++;return repo;}
  }});
  const search=()=>searchSourceFiles(repository,commit,{workingCopyId:'private',draftVersion:2,query:'arch'});
  const page=await search();
  assert.deepEqual(scanned,['design/chamber/plan.mjs','design/workshop/plan.mjs']);
  assert.deepEqual(page.matches.map(row=>row.path),scanned);
  assert.equal(page.nextCursor,null);
  assert.deepEqual(trees,['root','design','chamber','workshop']);
  assert.deepEqual([opens,disposed],[1,1]);
  id='replacement';
  await assert.rejects(search(),{code:'source_repository_mismatch'});
  assert.deepEqual([opens,disposed],[2,2]);
});

test('search reads executable source files and skips symlinks and submodules', async () => {
  const entries=[
    {type:'blob',name:'source',mode:0o100644},
    {type:'exec',name:'executable',mode:'100755'},
    {type:'blob',name:'symlink',mode:'120000'},
    {type:'commit',name:'submodule',mode:'160000'},
  ];
  const result=await searchSourceFiles({list:async()=>entries,readLimited:async(_,path)=>{
    assert.ok(['executable','source'].includes(path));
    return new TextEncoder().encode('needle');
  }},'a'.repeat(40),{workingCopyId:'draft',draftVersion:0,query:'needle'});
  assert.deepEqual(result.matches.map(match=>match.path),['executable','source']);
  assert.equal(result.skipped.unsupported,2);
});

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
  assert.ok(operations<=48);
  operations=0;
  const second=await searchSourceFiles(repository,commit,{...input,cursor:first.nextCursor});
  assert.deepEqual(second.matches,[{path:'z-result',line:1,column:1,excerpt:'needle'}]);
  assert.equal(second.nextCursor,null);
  assert.equal(first.skipped.oversized+second.skipped.oversized,2);
  assert.equal(first.skipped.binary+second.skipped.binary,2);
  assert.ok(operations<=48);
});

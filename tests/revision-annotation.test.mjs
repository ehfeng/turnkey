import assert from 'node:assert/strict';
import test from 'node:test';
import {reviewDesignChanges,validateRevisionAnnotation} from '../shared/revision-annotation.mjs';

test('source room changes, source-only refactors and shared assets request accurate annotations',()=>{
  const before={source:{commit:'a',build:{roomFingerprints:{hall:'1',study:'2'},sharedFingerprint:'x'}},
    catalog:{assets:[{id:'lamp',heightMm:200}]},design:{instances:[{id:'a',roomId:'study',assetRevision:'lamp'},{id:'b',roomId:'hall',assetRevision:'lamp'}]}};
  const after=structuredClone(before);after.source.commit='b';after.source.build.roomFingerprints.hall='3';
  const report=reviewDesignChanges(before,after);
  assert.deepEqual(report.roomIds,['hall']);assert.equal(report.shared,false);
  assert.throws(()=>validateRevisionAnnotation({intent:'Move the lamp',summaries:[]},report),{code:'missing_summaries'});
  assert.throws(()=>validateRevisionAnnotation({intent:'Move the lamp',summaries:[{roomId:'hall',text:'Shifted left.'},{roomId:'hall',text:'Again.'}]},report),{code:'invalid_summary'});
  after.source.build.roomFingerprints.hall='1';
  const refactor=reviewDesignChanges(before,after);
  assert.deepEqual(refactor.roomIds,[]);assert.equal(refactor.shared,true);
  after.catalog.assets[0].heightMm=150;
  assert.deepEqual(reviewDesignChanges(before,after).roomIds,['hall','study']);
});

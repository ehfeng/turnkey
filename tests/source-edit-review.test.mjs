import assert from 'node:assert/strict';
import test from 'node:test';
import {sourceEditReview} from '../preview/source-edit-review.mjs';

test('a browser resumes its submitted source edit after a lost acknowledgement without creating a new revision', async () => {
  const data = new Map(), commits = [];
  const storage = {getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};
  const settings = {projectId:'sample',branch:'main',actor:'sam',storage,getHead:async()=>'new-base',
    async call(tool,args) {
      if (tool === 'open_working_copy') return {workingCopyId:'original',baseRevisionId:'old-base',draftVersion:0};
      if (tool === 'edit_working_model') return {workingCopyId:'original',baseRevisionId:'old-base',draftVersion:1};
      if (tool === 'reconcile_working_copy') {
        assert.equal(args.workingCopyId,'original');
        assert.equal(args.ontoRevisionId,'new-base');
        return {workingCopyId:'rebased',baseRevisionId:'new-base',draftVersion:0};
      }
      if (tool === 'review_working_copy') {assert.equal(args.workingCopyId,'rebased');return {reportId:'fresh'};}
      assert.equal(tool,'commit_working_copy'); commits.push(args);
      if (commits.length === 1) throw new Error('Connection lost after commit');
      return {revisionId:'saved'};
    }};
  const first = sourceEditReview(settings);
  const staged = await first.review(first.begin({baseRevisionId:'old-base',operations:[{type:'move_furniture'}]}));
  const note = {intent:'Make room for the door',summaries:[{roomId:'den',text:'Moved chair'}]};
  await assert.rejects(first.publish(staged,note),/Connection lost/);
  assert.equal(sourceEditReview({...settings,actor:'guest'}).load(),null);
  const reopened = sourceEditReview(settings);
  const record = await reopened.review(reopened.load());
  assert.deepEqual(await reopened.publish(record,note),{revisionId:'saved'});
  assert.equal(reopened.load(),null);
  assert.deepEqual(commits[1],commits[0]);
  assert.equal(commits[0].expectedHeadRevisionId,'new-base');
  assert.equal(commits[0].reportId,'fresh');
});

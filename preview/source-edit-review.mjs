// Each step reuses its original operation ID after an interrupted response.
export function sourceEditReview({projectId, branch, actor, call, getHead, storage}) {
  const key = 'turnkey:source-review:' + JSON.stringify([projectId, branch, actor]);
  const load = () => JSON.parse(storage.getItem(key) ?? 'null');
  const save = record => { storage.setItem(key, JSON.stringify(record)); return record; };
  function begin(snapshot) {
    let record = load();
    if (record?.submitting || (record && snapshot.baseRevisionId === record.base &&
      JSON.stringify(record.edits) === JSON.stringify(snapshot.operations))) return record;
    return save({id:crypto.randomUUID(), base:snapshot.baseRevisionId, edits:snapshot.operations});
  }
  async function review(record) {
    if (record.submitting) return record;
    if (!record.edit) {
      const open = await call('open_working_copy', {branch, fromRevisionId:record.base, operationId:record.id + ':open'});
      record.edit = await call('edit_working_model', {workingCopyId:open.workingCopyId, expectedDraftVersion:open.draftVersion,
        edits:record.edits, operationId:record.id + ':edit'});
      save(record);
    }
    const head = await getHead();
    if (record.edit.baseRevisionId !== head) {
      const copy = record.edit;
      record.edit = await call('reconcile_working_copy', {workingCopyId:copy.workingCopyId, draftVersion:copy.draftVersion,
        ontoRevisionId:head, operationId:record.id + ':reconcile:' + head});
      delete record.annotation;
      save(record);
    }
    record.report = await call('review_working_copy', {workingCopyId:record.edit.workingCopyId, draftVersion:record.edit.draftVersion});
    return save(record);
  }
  async function publish(record, annotation) {
    if (!record.submitting) {
      const copy = record.edit;
      record.annotation = annotation;
      record.submitting = {workingCopyId:copy.workingCopyId, expectedDraftVersion:copy.draftVersion,
        expectedHeadRevisionId:copy.baseRevisionId, reportId:record.report.reportId, ...annotation,
        operationId:crypto.randomUUID()};
      save(record);
    }
    try {
      const result = await call('commit_working_copy', record.submitting);
      storage.removeItem(key);
      return result;
    } catch (error) {
      // A definitive rejection can be revised. An uncertain delivery needs
      // the same operation identity, even when the user reloads the page.
      if ([400,409,422].includes(error.status)) { delete record.submitting; save(record); }
      throw error;
    }
  }
  return {load,begin,review,publish};
}

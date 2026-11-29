import { projectError, required } from '../shared/project.mjs';

// A sequence is scoped to one branch. The revision in its cursor also binds the
// very first snapshot of a database upgraded from before the change log existed.
export function projectBranchSync({sql, rows, first, projectId, head, getRevision, getPatch, transaction, retention}) {
  if (!Number.isSafeInteger(retention) || retention < 1) throw new TypeError('changeRetention must be a positive integer.');
  sql.exec('CREATE TABLE IF NOT EXISTS project_branch_changes (project TEXT NOT NULL, branch TEXT NOT NULL, sequence INTEGER NOT NULL, document TEXT NOT NULL, PRIMARY KEY(project,branch,sequence))');
  const cursorFor = (branch, sequence, revision) => JSON.stringify([1, projectId, branch, sequence, revision]);
  const last = branch => first('SELECT MAX(sequence) AS n FROM project_branch_changes WHERE project=? AND branch=?',projectId,branch).n ?? 0;
  function branchHead(branch) {
    const id = head(required(branch, 'branch'));
    if (!id) throw projectError(404,'not_found','Project branch was not found.');
    return id;
  }
  function append(branch, previousRevisionId, revisionId, operationId, affectedObjectIds, roomIds = []) {
    const sequence = last(branch) + 1;
    const cursor = cursorFor(branch, sequence, revisionId);
    const change = {projectId,branch,cursor,previousRevisionId,revisionId,operationId,affectedObjectIds,roomIds};
    sql.exec('INSERT INTO project_branch_changes VALUES (?,?,?,?)',projectId,branch,sequence,JSON.stringify(change));
    if (sequence > retention) sql.exec('DELETE FROM project_branch_changes WHERE project=? AND branch=? AND sequence<=?',projectId,branch,sequence-retention);
  }
  function branchSnapshot({branch}) {
    return transaction(() => {
      const revisionId = branchHead(branch);
      return {projectId,branch,revisionId,revision:getRevision(revisionId),cursor:cursorFor(branch,last(branch),revisionId)};
    });
  }
  function branchChanges({branch,cursor,limit=100,includePatch=false}) {
    return transaction(() => {
      const headId = branchHead(branch);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw projectError(400,'invalid_limit','Change limit must be 1–200.');
      if (typeof includePatch !== 'boolean') throw projectError(400,'invalid_arguments','includePatch must be a boolean.');
      const invalid = () => projectError(400,'invalid_cursor','Use a sync cursor issued for this project and branch.');
      let parts;
      try {parts = JSON.parse(cursor);} catch {throw invalid();}
      if (!Array.isArray(parts) || parts.length !== 5 || parts[0] !== 1 || parts[1] !== projectId || parts[2] !== branch) throw invalid();
      const [, , , sequence, revision] = parts;
      const newest = last(branch);
      if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > newest) throw invalid();
      const page = rows('SELECT sequence,document FROM project_branch_changes WHERE project=? AND branch=? AND sequence>? ORDER BY sequence LIMIT ?',projectId,branch,sequence,limit);
      if (page.length && page[0].sequence !== sequence+1) throw projectError(410,'cursor_expired','Reload a branch snapshot and resume from its cursor.');
      const changes = [];
      let patchBytes = 0;
      for (const row of page) {
        const change = JSON.parse(row.document);
        if (!changes.length && change.previousRevisionId !== revision) throw invalid();
        if (includePatch) {
          const patch = getPatch(change);
          const size = new TextEncoder().encode(JSON.stringify(patch)).length;
          // A large change can still be opened through its immutable revision.
          // Bound the combined patch payload even when the caller requests 200.
          if (size <= 1024*1024) {
            if (patchBytes + size > 1024*1024) break;
            change.patch = patch;
            patchBytes += size;
          }
        }
        changes.push(change);
      }
      if (!page.length && revision !== headId) throw invalid();
      return {projectId,branch,changes,nextCursor:changes.at(-1)?.cursor ?? cursor,hasMore:sequence+changes.length<newest};
    });
  }
  return {append,branchSnapshot,branchChanges};
}

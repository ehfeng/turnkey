import {projectError} from '../shared/project.mjs';

export const designRequestEventActions = {
  'design_request.submitted':['submit', 'resubmit'],
  'design_request.reviewed':['comment', 'request_changes', 'close'],
  'design_request.merged':['merge'],
};
const initialCursor = '00000000-0000-0000-0000-000000000000';

// Request activity is private even from other project members. Keep this log
// separate from project_events and recheck access against the request on read.
export function createDesignEventLog({sql, projectId, now = Date.now}) {
  const rows = (query, ...args) => [...sql.exec(query, projectId, ...args)];
  sql.exec(`CREATE TABLE IF NOT EXISTS design_request_events (
    ordinal INTEGER PRIMARY KEY, project TEXT NOT NULL, id TEXT NOT NULL, cursor TEXT NOT NULL UNIQUE, created INTEGER NOT NULL,
    name TEXT NOT NULL, request_id TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL, action TEXT NOT NULL)`);
  sql.exec('CREATE INDEX IF NOT EXISTS design_event_latest ON design_request_events(project,ordinal)');
  sql.exec('CREATE INDEX IF NOT EXISTS design_event_feed ON design_request_events(project,name,ordinal)');
  sql.exec('CREATE INDEX IF NOT EXISTS design_event_request ON design_request_events(project,request_id,name,ordinal)');

  function append(action, {requestId, version, status}) {
    const name = Object.keys(designRequestEventActions).find(key => designRequestEventActions[key].includes(action));
    sql.exec(`INSERT INTO design_request_events(project,id,cursor,created,name,request_id,version,status,action)
      VALUES(?,?,?,?,?,?,?,?,?)`, projectId, crypto.randomUUID(), crypto.randomUUID(), now(), name, requestId, version, status, action);
  }

  function latest(filter) {
    // Client-visible positions follow only that principal's matching events.
    // Internal scheduling can use a project-wide position without a filter.
    if (filter) return matching({...filter, after:0, maxAgeMs:null}, 1, true)[0]?.ordinal ?? 0;
    return rows('SELECT COALESCE(MAX(ordinal),0) AS ordinal FROM design_request_events WHERE project=?')[0].ordinal;
  }

  // A position may point at another contributor's event. Use an independent
  // token so a cursor never includes its event ID, sequence number or payload.
  function cursor(ordinal) {
    if (ordinal === 0) return initialCursor;
    return rows('SELECT cursor FROM design_request_events WHERE project=? AND ordinal=?', ordinal)[0]?.cursor;
  }

  function ordinal(cursor) {
    if (cursor === initialCursor) return 0;
    if (typeof cursor !== 'string') return undefined;
    return rows('SELECT ordinal FROM design_request_events WHERE project=? AND cursor=?', cursor)[0]?.ordinal;
  }

  function checkAccess({subject, owner, requestId}) {
    if (typeof subject !== 'string' || !subject) {
      throw projectError(401, 'design_sign_in_required', 'Sign in to work on a design request.');
    }
    if (requestId != null && !rows('SELECT 1 FROM design_requests WHERE project=? AND id=? AND (author=? OR ?=1)',
      requestId, subject, Number(owner === true)).length) {
      throw projectError(404, 'design_request_not_found', 'Design request is unavailable.');
    }
  }

  function matching({subject, owner, name, requestId, after = 0, maxAgeMs}, limit, backwards = false) {
    checkAccess({subject, owner, requestId});
    const where = ['e.project=?', 'e.name=?', 'e.ordinal>?', '(r.author=? OR ?=1)'];
    const params = [name, after, subject, Number(owner === true)];
    if (requestId != null) {
      where.push('e.request_id=?');
      params.push(requestId);
    }
    if (maxAgeMs != null) {
      where.push(backwards ? 'e.created<?' : 'e.created>=?');
      params.push(now() - maxAgeMs);
    }
    return rows(`SELECT e.* FROM design_request_events e
      JOIN design_requests r ON r.project=e.project AND r.id=e.request_id
      WHERE ${where.join(' AND ')} ORDER BY e.ordinal ${backwards ? 'DESC' : 'ASC'} LIMIT ?`, ...params, limit);
  }

  function resolve(filter) {
    if (filter.maxAgeMs == null) checkAccess(filter);
    else {
      const [skipped] = matching(filter, 1, true);
      if (skipped) return {after:skipped.ordinal, truncated:true};
    }
    return {after:filter.after ?? 0, truncated:false};
  }

  function read(filter) {
    return matching(filter, filter.limit ?? 100).map(row => ({
      ordinal:row.ordinal, eventId:row.id, name:row.name, timestamp:new Date(row.created).toISOString(),
      data:{projectId, requestId:row.request_id, version:row.version, status:row.status, action:row.action},
    }));
  }

  return {append, latest, cursor, ordinal, resolve, read, checkAccess};
}

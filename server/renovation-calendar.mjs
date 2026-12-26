import {sha256Hex} from '../shared/digest.mjs';
import {canEditProject} from '../shared/project-members.mjs';
import {renovationCalendar} from '../shared/renovation-calendar.mjs';

const hash = token => sha256Hex(new TextEncoder().encode(token));
const missing = {status:404};

// A single opt-in feed per home. Keep only the digest. Never return the
// creator's identity or the plaintext link from status or project reads.
export async function projectCalendar({sql, store, directory}, action, credential) {
  const id = store.projectId;
  sql.exec('CREATE TABLE IF NOT EXISTS project_calendar(project TEXT PRIMARY KEY, digest TEXT, creator TEXT)');
  const current = () => [...sql.exec('SELECT digest,creator FROM project_calendar WHERE project=?',id)][0];
  if (action === 'feed') {
    if (!/^[0-9a-f]{64}$/.test(credential)) return missing;
    const digest = await hash(credential);
    const row = current();
    if (row?.digest !== digest) return missing;
    const member = await directory.membership(row.creator,id);
    if (!canEditProject(member?.role) || current()?.digest !== digest) return missing;
    return {status:200, calendar:renovationCalendar(id,store.getRenovation())};
  }
  if (!credential || !canEditProject((await directory.membership(credential,id))?.role)) return {status:403};
  if (action === 'status') return {status:200, active:Boolean(current())};
  if (action === 'revoke') {
    sql.exec('DELETE FROM project_calendar WHERE project=?',id);
    return {status:200, active:false};
  }
  if (action !== 'create') return missing;
  const token = crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-','');
  const digest = await hash(token);
  if (current()) return {status:409, active:true};
  sql.exec('INSERT INTO project_calendar VALUES(?,?,?)',id,digest,credential);
  return {status:200, active:true, token};
}

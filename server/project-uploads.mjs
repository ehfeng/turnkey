// Keep a verified, project-scoped asset ID separate from its private physical key.
// Every upload generation uses a different key, so a delayed cleanup cannot delete
// the bytes of a later upload of the same image.
export function createProjectUploadRegistry({sql, transaction, projectId, objects, now = Date.now,
  ttlMs = 24 * 60 * 60 * 1000, isRetained = () => false, scheduleSweep}) {
  if (!projectId || !['put','get','delete'].every(k => typeof objects?.[k]==='function') ||
      !Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new TypeError('Provide a project, immutable object backend and upload lifetime.');
  sql.exec('CREATE TABLE IF NOT EXISTS project_uploads (project TEXT NOT NULL, physical_key TEXT NOT NULL, id TEXT NOT NULL, metadata TEXT NOT NULL, status TEXT NOT NULL, expires INTEGER, PRIMARY KEY(project,physical_key))');
  sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS project_upload_id ON project_uploads(project,id) WHERE status='ready'");
  sql.exec('CREATE INDEX IF NOT EXISTS project_upload_expiry ON project_uploads(project,expires)');
  const first = (query,...args) => Array.from(sql.exec(query,...args))[0];
  const ready = id => first("SELECT physical_key,metadata FROM project_uploads WHERE project=? AND id=? AND status='ready'",projectId,id);
  const hasTable = name => first("SELECT name FROM sqlite_master WHERE type='table' AND name=?",name);

  // The retained component table contains the historical state of every branch
  // and checkpoint. A pending merge plan can also hold unpublished references.
  function retained(asset) {
    if (isRetained(asset)) return true;
    for (const [table,column] of [['project_components','content'],['project_merge_plans','document']]) {
      if (hasTable(table) && first(`SELECT 1 FROM ${table} r, json_tree(r.${column}) ref WHERE r.project=? AND ref.type='text' AND ref.atom IN (?,?,?) LIMIT 1`,
        projectId,asset.id,asset.storageKey,asset.sha256)) return true;
    }
    return false;
  }

  async function remove(key) {
    await objects.delete(key);
    sql.exec("DELETE FROM project_uploads WHERE project=? AND physical_key=? AND status='discard'",projectId,key);
  }
  async function sweep(limit = 20) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new TypeError('Invalid upload cleanup limit.');
    const keys = transaction(() => {
      const old = Array.from(sql.exec('SELECT physical_key,metadata,status FROM project_uploads WHERE project=? AND expires<=? ORDER BY expires LIMIT ?',projectId,now(),limit));
      const discarded = [];
      for (const row of old) {
        if (row.status === 'ready' && retained(JSON.parse(row.metadata))) {
          sql.exec('UPDATE project_uploads SET expires=NULL WHERE project=? AND physical_key=?',projectId,row.physical_key);
        } else {
          sql.exec("UPDATE project_uploads SET status='discard' WHERE project=? AND physical_key=?",projectId,row.physical_key);
          discarded.push(row.physical_key);
        }
      }
      return discarded;
    });
    for (const key of keys) await remove(key);
    return keys.length;
  }

  async function put(asset,bytes) {
    if (ready(asset.id)) {
      sql.exec("UPDATE project_uploads SET expires=? WHERE project=? AND id=? AND status='ready' AND expires IS NOT NULL",now()+ttlMs,projectId,asset.id);
      return;
    }
    const key = 'uploads/'+encodeURIComponent(projectId)+'/'+crypto.randomUUID();
    sql.exec("INSERT INTO project_uploads VALUES (?,?,?,?,'writing',?)",projectId,key,asset.id,JSON.stringify(asset),now()+ttlMs);
    try {
      await scheduleSweep?.(now()+ttlMs);
      await objects.put(key,bytes,asset);
      const state = transaction(() => {
        if (!first("SELECT 1 FROM project_uploads WHERE project=? AND physical_key=? AND status='writing'",projectId,key)) return 'expired';
        if (ready(asset.id)) {
          sql.exec("UPDATE project_uploads SET status='discard',expires=? WHERE project=? AND physical_key=?",now(),projectId,key);
          return 'duplicate';
        }
        sql.exec("UPDATE project_uploads SET status='ready',expires=? WHERE project=? AND physical_key=?",now()+ttlMs,projectId,key);
        return 'ready';
      });
      if (state === 'expired') throw new Error('Upload expired before verification finished.');
      if (state === 'duplicate') await remove(key);
    } catch (error) {
      // The storage write can have succeeded even if its acknowledgment was lost.
      sql.exec("UPDATE project_uploads SET status='discard',expires=? WHERE project=? AND physical_key=?",now(),projectId,key);
      await remove(key);
      throw error;
    }
  }
  function nextExpiry() {
    return first('SELECT MIN(expires) AS deadline FROM project_uploads WHERE project=?',projectId)?.deadline ?? null;
  }
  return {put, sweep, nextExpiry,
    resolveAsset(id) { const row = ready(id); return row ? JSON.parse(row.metadata) : null; },
    async get(key,options) {
      const digest = /^images\/([a-f0-9]{64})$/.exec(key)?.[1];
      const row = digest && ready('image:'+digest);
      return row ? objects.get(row.physical_key,JSON.parse(row.metadata),options) : null;
    }};
}

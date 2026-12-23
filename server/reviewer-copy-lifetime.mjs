import {isReviewerCopyId,isReviewerSubject} from '../shared/reviewer.mjs';
import {connectorPath} from '../shared/project-links.mjs';
import {serveReviewerCopy} from './reviewer-copy.mjs';

const lifetime = 24 * 60 * 60 * 1000;
const missing = () => new Response(null,{status:404});

// The directory supplies a grant-specific name in the native namespace.
// This object never provisions an ordinary project, opens a bucket, or
// dispatches a viewer job. Serialize calls with the expiry alarm so a
// pending edit cannot restore a revision after the reset.
export function reviewerCopyLifetime(ctx,env,registered) {
  const {storage} = ctx;
  const {sql} = storage;
  function eligible(id) {
    return isReviewerCopyId(id) && !registered() && id !== env.PROJECT_ID &&
      id !== env.SOURCE_PROJECT_ID && env.PROJECTS.idFromName(id).equals(ctx.id);
  }
  function current() {
    const [exists] = sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reviewer_copy'");
    if (exists) return [...sql.exec('SELECT id,subject,expires FROM reviewer_copy WHERE singleton=1')][0];
  }
  // SQLite deleteAll is atomic. Check the object name and registration
  // again before deleting. No caller-supplied URL can select the target.
  // https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#deleteall
  async function clear(copy) {
    if (!eligible(copy.id)) throw Error('Unexpected reviewer copy identity.');
    await storage.deleteAll();
  }
  return {
    async serve(request,{projectId,actorId}) {
      const url = new URL(request.url);
      if (!eligible(projectId) || !isReviewerSubject(actorId) || request.method!=='POST' ||
          request.headers.has('Upgrade') || url.origin!==env.IDENTITY_ORIGIN ||
          url.pathname!==connectorPath(projectId)) return missing();
      return ctx.blockConcurrencyWhile(async ()=>{
        if (!eligible(projectId)) return missing();
        let copy = current();
        if (copy && (copy.id!==projectId || copy.subject!==actorId)) return missing();
        if (copy && copy.expires<=Date.now()) {
          await clear(copy);
          copy = null;
        }
        if (!copy) {
          // Refuse to adopt a pre-existing project, even one predating the
          // reserved name range. Arm before persisting any reviewer input.
          const [other] = sql.exec(`SELECT 1 FROM sqlite_master WHERE type='table'
            AND name <> 'project_registration' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' LIMIT 1`);
          if (other) return missing();
          const expires = Date.now()+lifetime;
          await storage.setAlarm(expires);
          sql.exec('CREATE TABLE reviewer_copy(singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL,subject TEXT NOT NULL,expires INTEGER NOT NULL)');
          sql.exec('INSERT INTO reviewer_copy VALUES(1,?,?,?)',projectId,actorId,expires);
        }
        return serveReviewerCopy(request,{storage,projectId,actorId});
      });
    },
    alarm() {
      if (!current()) return;
      return ctx.blockConcurrencyWhile(async ()=>{
        const copy = current();
        if (!copy || !eligible(copy.id)) return;
        if (copy.expires<=Date.now()) await clear(copy);
        else await storage.setAlarm(copy.expires);
      });
    },
  };
}

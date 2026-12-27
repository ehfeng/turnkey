import {estimatePermit, minimumResponses, validDuration, validPermitGroup} from '../shared/permit-history.mjs';
import {isReviewerHomeId, isReviewerSubject} from '../shared/reviewer.mjs';

const rejected = {accepted:false};
const error = (status, code, message) => ({error:{status, code, message}});
const invalid = () => error(400, 'invalid_arguments', 'Invalid permit history arguments.');
const positive = n => Number.isSafeInteger(n) && n > 0;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const only = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key));
const group = row => [row.jurisdiction,row.permitType,row.pathway];
const sameGroup = (a,b) => a.jurisdiction === b.jurisdiction && a.permitType === b.permitType && a.pathway === b.pathway;
const match = 'jurisdiction=? AND permit_type=? AND pathway=?';

// Lives in the existing account directory. Only the private consent record
// links a home to its current contributions. A new grant gets a new source.
export function createWorkHistory({run, first, transaction, membership, now}) {
  transaction(() => {
    run(`CREATE TABLE IF NOT EXISTS home_work_consent (
      home TEXT PRIMARY KEY, version INTEGER NOT NULL, source TEXT UNIQUE, grantor TEXT)`);
    run('CREATE INDEX IF NOT EXISTS home_work_grantor ON home_work_consent(grantor)');
    run(`CREATE TABLE IF NOT EXISTS home_work_operations (
      home TEXT NOT NULL, operation TEXT NOT NULL, subject TEXT NOT NULL, expected INTEGER NOT NULL,
      enabled INTEGER NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(home,operation))`);
    run('CREATE INDEX IF NOT EXISTS home_work_actor ON home_work_operations(subject)');
    // A null outcome is a tombstone. Keep its version until consent ends so
    // an out-of-order delivery cannot resurrect a retracted contribution.
    run(`CREATE TABLE IF NOT EXISTS work_history (
      sequence INTEGER PRIMARY KEY, source TEXT NOT NULL, contribution TEXT NOT NULL, version INTEGER NOT NULL,
      jurisdiction TEXT, permit_type TEXT, pathway TEXT, days INTEGER, observed INTEGER,
      UNIQUE(source,contribution))`);
    run(`CREATE INDEX IF NOT EXISTS work_history_group ON work_history(source,jurisdiction,permit_type,pathway)`);
    run(`CREATE TABLE IF NOT EXISTS permit_benchmarks (
      jurisdiction TEXT NOT NULL, permit_type TEXT NOT NULL, pathway TEXT NOT NULL,
      home_count INTEGER NOT NULL, as_of TEXT NOT NULL, PRIMARY KEY(jurisdiction,permit_type,pathway))`);
    run(`CREATE TABLE IF NOT EXISTS permit_duration_bins (
      jurisdiction TEXT NOT NULL, permit_type TEXT NOT NULL, pathway TEXT NOT NULL,
      days INTEGER NOT NULL CHECK(days BETWEEN 0 AND 36500), completed INTEGER NOT NULL, pending INTEGER NOT NULL,
      PRIMARY KEY(jurisdiction,permit_type,pathway,days))`);
  });

  // Each home contributes its most recently published eligible case in a
  // group. Refresh only the groups touched, never scan history on reads.
  function latest(source, key) {
    return first(`SELECT days,observed FROM work_history WHERE source=? AND ${match}
      ORDER BY sequence DESC LIMIT 1`, source, ...key);
  }

  function adjust(key, {days, observed}, delta) {
    const asOf = new Date(now()).toISOString().slice(0,10);
    run(`INSERT INTO permit_benchmarks VALUES (?,?,?,?,?)
      ON CONFLICT DO UPDATE SET home_count=home_count+excluded.home_count,as_of=excluded.as_of`,
      ...key, delta, asOf);
    run(`INSERT INTO permit_duration_bins VALUES (?,?,?,?,?,?)
      ON CONFLICT DO UPDATE SET completed=completed+excluded.completed,pending=pending+excluded.pending`,
      ...key, days, observed ? delta : 0, observed ? 0 : delta);
    if (delta < 0) {
      run(`DELETE FROM permit_duration_bins WHERE ${match} AND days=? AND completed=0 AND pending=0`, ...key, days);
      run(`DELETE FROM permit_benchmarks WHERE ${match} AND home_count=0`, ...key);
    }
  }

  function publish(home, input) {
    if (!only(input,['consentVersion','contributionId','version','outcome'])) return rejected;
    const {consentVersion,contributionId,version,outcome} = input;
    if (!positive(consentVersion) || !positive(version) || typeof contributionId !== 'string' || !uuid.test(contributionId) ||
        (outcome !== null && (!only(outcome,['jurisdiction','permitType','pathway','days','observed']) ||
        !validPermitGroup(outcome) || !validDuration(outcome.days) || typeof outcome.observed !== 'boolean'))) return rejected;

    return transaction(() => {
      const source = first(`SELECT source FROM home_work_consent JOIN homes ON home=id
        WHERE home=? AND ready=1 AND version=?`, home, consentVersion)?.source;
      if (!source) return rejected;
      const previous = first(`SELECT version,jurisdiction,permit_type AS permitType,pathway,days,observed
        FROM work_history WHERE source=? AND contribution=?`, source, contributionId);
      if (previous && previous.version >= version) {
        const same = outcome ? sameGroup(previous,outcome) && previous.days === outcome.days &&
          previous.observed === Number(outcome.observed) : previous.jurisdiction === null;
        return {accepted:previous.version === version && same};
      }

      const touched = [];
      if (previous?.jurisdiction) touched.push(group(previous));
      if (outcome && (!previous || !sameGroup(previous,outcome))) touched.push(group(outcome));
      const before = touched.map(key => latest(source,key));
      run(`INSERT OR REPLACE INTO work_history
        (source,contribution,version,jurisdiction,permit_type,pathway,days,observed) VALUES (?,?,?,?,?,?,?,?)`,
        source, contributionId, version, ...(outcome ? [...group(outcome),outcome.days,Number(outcome.observed)] :
          [null,null,null,null,null]));
      touched.forEach((key,index) => {
        const prior = before[index], current = latest(source,key);
        if (prior?.days === current?.days && prior?.observed === current?.observed) return;
        if (prior) adjust(key,prior,-1);
        if (current) adjust(key,current,1);
      });
      return {accepted:true};
    });
  }

  function clearSource(source) {
    if (!source) return;
    const samples = run(`SELECT jurisdiction,permit_type AS permitType,pathway,days,observed FROM work_history
      WHERE sequence IN (SELECT MAX(sequence) FROM work_history WHERE source=? AND jurisdiction IS NOT NULL
      GROUP BY jurisdiction,permit_type,pathway)`, source);
    for (const row of samples) adjust(group(row),row,-1);
    run('DELETE FROM work_history WHERE source=?', source);
  }

  const consent = home => first('SELECT version,source FROM home_work_consent WHERE home=?', home) ?? {version:0};
  function change(home, current, grantor) {
    clearSource(current.source);
    const version = current.version + 1;
    run(`INSERT INTO home_work_consent VALUES (?,?,?,?) ON CONFLICT(home) DO UPDATE SET
      version=excluded.version,source=excluded.source,grantor=excluded.grantor`,
      home, version, grantor ? crypto.randomUUID() : null, grantor);
    return version;
  }

  function configure(home, input) {
    const {subject,enabled,expectedVersion,operationId} = input;
    if (!only(input,['subject','enabled','expectedVersion','operationId']) ||
        typeof enabled !== 'boolean' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 ||
        typeof operationId !== 'string' || !operationId.trim() || operationId.length > 1024) return invalid();
    return transaction(() => {
      const prior = first('SELECT * FROM home_work_operations WHERE home=? AND operation=?', home, operationId);
      if (prior) {
        if (prior.subject !== subject || prior.expected !== expectedVersion || Boolean(prior.enabled) !== enabled)
          return error(409, 'operation_reused', 'This operation ID identifies a different request or actor.');
        return {enabled,version:prior.version};
      }
      const current = consent(home);
      if (current.version !== expectedVersion)
        return error(409, 'stale_consent_version', 'Reload the sharing status before changing it.');
      const version = Boolean(current.source) === enabled ? current.version : change(home,current,enabled ? subject : null);
      run('INSERT INTO home_work_operations VALUES (?,?,?,?,?,?)', home,operationId,subject,expectedVersion,Number(enabled),version);
      return {enabled,version};
    });
  }

  function estimate(input) {
    const {elapsedDays=0} = input;
    if (!only(input,['subject','jurisdiction','permitType','pathway','elapsedDays']) ||
        !validPermitGroup(input) || !validDuration(elapsedDays)) return invalid();
    const key = group(input);
    const sample = first(`SELECT home_count,as_of FROM permit_benchmarks WHERE ${match} AND home_count>=?`,
      ...key, minimumResponses);
    const bins = sample ? [...run(`SELECT days,completed,pending FROM permit_duration_bins WHERE ${match} ORDER BY days`, ...key)] : [];
    return estimatePermit({bins, homeCount:sample?.home_count ?? 0, elapsedDays, asOf:sample?.as_of});
  }

  function workHistory(home, action, input) {
    // Coordinator-only RPCs. Delivery checks the generation before sending a
    // batch, and again at commit so a concurrent withdrawal always wins.
    if (action === 'deliveryStatus' && typeof home === 'string') {
      const {source,version} = consent(home);
      return {enabled:Boolean(source),version};
    }
    if (action === 'publish') return typeof home === 'string' ? publish(home,input) : rejected;
    const subject = input?.subject;
    const member = typeof subject === 'string' && typeof home === 'string' && !isReviewerSubject(subject) &&
      !isReviewerHomeId(home) && membership(subject,home);
    if (!member) return error(404, 'unavailable', 'Project unavailable.');
    const canManage = member.role === 'owner';
    if (action === 'configure')
      return canManage ? configure(home,input) : error(403, 'owner_required', 'Only an owner can change sharing.');
    if (action === 'status') {
      const {source,version} = consent(home);
      return {enabled:Boolean(source),version,canManage};
    }
    if (action === 'estimate') return estimate(input);
    return invalid();
  }

  // Called within the directory's lifecycle transactions. Restoring a home
  // never restores a grant or permits delivery under an old consent version.
  const archive = home => change(home,consent(home),null);
  function forgetHome(home) {
    clearSource(consent(home).source);
    run('DELETE FROM home_work_consent WHERE home=?', home);
    run('DELETE FROM home_work_operations WHERE home=?', home);
  }
  function forgetMember(subject,home) {
    if (first('SELECT 1 FROM home_work_consent WHERE home=? AND grantor=?', home,subject)) archive(home);
  }
  function forgetAccount(subject) {
    for (const row of [...run('SELECT home FROM home_work_consent WHERE grantor=?',subject)]) archive(row.home);
    run('DELETE FROM home_work_operations WHERE subject=?',subject);
  }
  return {workHistory,archive,forgetHome,forgetMember,forgetAccount};
}

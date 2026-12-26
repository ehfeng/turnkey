import {projectError} from '../shared/project.mjs';
import {renovationLimits} from '../shared/renovation.mjs';
import {permitEventKinds,permitSources,validDuration,validPermitGroup} from '../shared/permit-history.mjs';

// Keep the full audit trail bounded for getPermitCase, including replaced observations.
const maxEvents = 100;
const idPattern = new RegExp(renovationLimits.idPattern);
const validId = id => typeof id === 'string' && id.length <= renovationLimits.id && idPattern.test(id);

function invalid(message) {
  throw projectError(400,'invalid_permit',message);
}

function onlyFields(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => fields.includes(key));
}

function checkEvent(event, today) {
  if (!onlyFields(event,['kind','occurredOn','source','note','corrects']) || !permitEventKinds.includes(event.kind))
    invalid('Supply one permit milestone with its date, source and optional note or correction.');
  if (!permitSources.includes(event.source)) invalid('Identify the source as owner, contractor or agency.');
  const {occurredOn,note,corrects} = event;
  if (typeof occurredOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(occurredOn) || occurredOn.startsWith('0000') ||
      !Number.isFinite(Date.parse(occurredOn)) || new Date(occurredOn).toISOString().slice(0,10) !== occurredOn || occurredOn > today)
    invalid('Use the actual date of the observation in YYYY-MM-DD format, no later than today.');
  if (note !== undefined && (typeof note !== 'string' || note.length > renovationLimits.notes ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(note)))
    invalid('Enter a valid permit note of up to '+renovationLimits.notes+' characters.');
  if (corrects !== undefined && !validId(corrects)) invalid('Use the ID of the observation being corrected.');
}

const responses = ['corrections_requested','approved','issued'];
const next = {
  initial:['submitted','intake_accepted'],
  submitted:['intake_accepted','still_waiting','withdrawn',...responses],
  intake_accepted:['still_waiting','withdrawn',...responses],
  corrections_requested:['resubmitted','withdrawn'],
  resubmitted:['intake_accepted','still_waiting','withdrawn',...responses],
  approved:['still_waiting','issued','withdrawn'],
  issued:[],withdrawn:[],
};

// Corrections replace a logical milestone in place, even when recorded after
// subsequent events. Validate the entire effective timeline before committing.
function summarize(events) {
  const effective = [], slots = new Map();
  for (const event of events) {
    const index = event.corrects ? slots.get(event.corrects) : effective.length;
    if (index === undefined) invalid('Correct an existing, unsuperseded observation in this permit case.');
    slots.delete(event.corrects);
    slots.set(event.id,index);
    effective[index] = event;
  }
  let status = 'initial', lastDate, intake, responded = false, firstResponse = null;
  for (const {kind,occurredOn} of effective) {
    if (!next[status].includes(kind))
      invalid(status === 'initial' ? 'Start with submitted or intake_accepted.' : 'Cannot record '+kind+' after '+status+'.');
    if (occurredOn < lastDate) invalid('Permit milestone dates must be in chronological order.');
    lastDate = occurredOn;
    if (kind !== 'still_waiting') status = kind;

    // An unconfirmed day is not evidence of continued waiting. Never start
    // the clock at submission or restart it for a later review cycle.
    if (responded) continue;
    if (kind === 'intake_accepted') intake = occurredOn;
    responded = responses.includes(kind);
    if (intake) {
      const days = (Date.parse(occurredOn) - Date.parse(intake)) / 86400000;
      if (!validDuration(days)) invalid('The first review exceeds the supported duration.');
      firstResponse = {days,observed:responded};
    }
  }
  return {status,firstResponse};
}

// Cases belong to the project. Linking a submitted design or a schedule task
// does not advance either version, and later edits never erase observations.
export function createProjectPermits({sql,projectId,transaction,operation,emit,now,first,rows,missing,getRevision,getRenovation}) {
  sql.exec(`CREATE TABLE IF NOT EXISTS project_permit_cases (
    project TEXT NOT NULL,caseId TEXT NOT NULL,version INTEGER NOT NULL,permit TEXT NOT NULL,
    status TEXT NOT NULL,contributionId TEXT NOT NULL,outcome TEXT,
    PRIMARY KEY(project,caseId),UNIQUE(project,contributionId))`);
  sql.exec(`CREATE TABLE IF NOT EXISTS project_permit_events (
    project TEXT NOT NULL,caseId TEXT NOT NULL,version INTEGER NOT NULL,document TEXT NOT NULL,
    PRIMARY KEY(project,caseId,version))`);
  sql.exec(`CREATE TABLE IF NOT EXISTS project_permit_sharing (
    project TEXT PRIMARY KEY,enabled INTEGER NOT NULL,version INTEGER NOT NULL,needsSync INTEGER NOT NULL DEFAULT 0)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS project_permit_outbox (
    ordinal INTEGER PRIMARY KEY,project TEXT NOT NULL,contributionId TEXT NOT NULL,UNIQUE(project,contributionId))`);

  function find(caseId) {
    if (!validId(caseId)) invalid('Use 1–64 letters, digits, underscores or hyphens for the case ID.');
    return first('SELECT * FROM project_permit_cases WHERE project=? AND caseId=?',projectId,caseId);
  }
  function history(caseId) {
    return rows('SELECT document FROM project_permit_events WHERE project=? AND caseId=? ORDER BY version',projectId,caseId)
      .map(row => JSON.parse(row.document));
  }
  function summary({caseId,version,status,permit,outcome}) {
    const response = JSON.parse(outcome);
    return {caseId,version,status,permit:JSON.parse(permit),
      firstResponse:response && {days:response.days,observed:response.observed}};
  }
  function getPermitCase(caseId) {
    const row = find(caseId);
    if (!row) throw missing('Permit case');
    const events = history(caseId);
    const byId = new Map(events.map(event => [event.id,event]));
    for (const event of events) if (event.corrects) byId.get(event.corrects).supersededBy = event.id;
    return {...summary(row),events};
  }
  function listPermitCases() {
    return rows('SELECT * FROM project_permit_cases WHERE project=? ORDER BY caseId',projectId).map(summary);
  }

  function checkPermit(permit) {
    if (!onlyFields(permit,['jurisdiction','permitType','pathway','taskId','revisionId']) || !validPermitGroup(permit))
      invalid('Identify the jurisdiction, permit type and pathway with lowercase, hyphen-separated identifiers.');
    if (permit.taskId !== undefined && (!validId(permit.taskId) ||
        !getRenovation().tasks.some(task => task.id === permit.taskId && task.kind === 'permit')))
      invalid('Link an existing permit task from this project.');
    if (permit.revisionId !== undefined) getRevision(permit.revisionId,{includeState:false});
  }
  function recordPermitEvent(input) {
    return operation('record_permit_event',input,op => {
      const {caseId,expectedVersion} = op;
      const prior = find(caseId);
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) invalid('Supply the current case version, or 0 to start a case.');
      if (expectedVersion !== (prior?.version ?? 0))
        throw projectError(409,'stale_permit_version','Reload the permit case before recording the observation.',{version:prior?.version ?? 0});
      if (expectedVersion >= maxEvents) invalid('A permit case supports up to '+maxEvents+' observations including corrections.');
      if (!prior) checkPermit(op.permit);
      else if (op.permit !== undefined) invalid('Supply permit details only when starting a case.');
      const actorId = typeof op.actor === 'string' ? op.actor : op.actor.id ?? op.actor.subject;
      if (typeof actorId !== 'string' || !actorId) invalid('A permit observation requires an identified editor.');
      const recordedAt = now();
      checkEvent(op.event,recordedAt.slice(0,10));
      const event = {...op.event,id:crypto.randomUUID(),actorId,recordedAt};
      const version = expectedVersion + 1;
      const {status,firstResponse} = summarize([...history(caseId),event]);
      const permit = prior ? JSON.parse(prior.permit) : op.permit;
      const contributionId = prior?.contributionId ?? crypto.randomUUID();
      // Explicit projection only. The queue never needs a case ID, a date,
      // an author, evidence, design references or a copy of the private log.
      const {jurisdiction,permitType,pathway} = permit;
      const outcome = firstResponse && JSON.stringify({jurisdiction,permitType,pathway,...firstResponse});
      sql.exec(`INSERT INTO project_permit_cases(project,caseId,version,permit,status,contributionId,outcome) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(project,caseId) DO UPDATE SET version=excluded.version,status=excluded.status,outcome=excluded.outcome`,
        projectId,caseId,version,JSON.stringify(permit),status,contributionId,outcome);
      sql.exec('INSERT INTO project_permit_events(project,caseId,version,document) VALUES(?,?,?,?)',
        projectId,caseId,version,JSON.stringify(event));
      // Retract removed intakes with a null outcome. Later review rounds and
      // private note edits must not republish an unchanged first response.
      if (outcome !== (prior?.outcome ?? null)) sql.exec(`INSERT OR IGNORE INTO project_permit_outbox(project,contributionId)
        SELECT project,? FROM project_permit_sharing WHERE project=? AND enabled=1`,contributionId,projectId);
      emit('project.permit_event_recorded',op.operationId,op.actor,null,null,null,{caseId,version});
      return {caseId,version,status,event,firstResponse};
    });
  }

  // If the directory committed a change but the reply was lost, refresh the
  // grant on an alarm even if this home has never published anything.
  function requestPermitSync() {
    sql.exec(`INSERT INTO project_permit_sharing(project,enabled,version,needsSync) VALUES(?,0,0,1)
      ON CONFLICT(project) DO UPDATE SET needsSync=1`,projectId);
  }
  function hasPendingPermitWork() {
    return Boolean(first(`SELECT 1 FROM project_permit_outbox WHERE project=?
      UNION ALL SELECT 1 FROM project_permit_sharing WHERE project=? AND needsSync=1 LIMIT 1`,projectId,projectId));
  }

  // Mirror the directory's authoritative consent generation. A delayed read or
  // an in-flight acknowledgement cannot undo a newer edit or consent change.
  function setPermitSharing({enabled,version}) {
    if (typeof enabled !== 'boolean' || !Number.isSafeInteger(version) || version < 0 || (enabled && !version))
      invalid('Supply the current permit sharing setting and consent version.');
    return transaction(() => {
      const prior = first('SELECT enabled,version,needsSync FROM project_permit_sharing WHERE project=?',projectId);
      if (prior?.needsSync && version === prior.version)
        sql.exec('UPDATE project_permit_sharing SET needsSync=0 WHERE project=?',projectId);
      if (version <= (prior?.version ?? 0)) return {enabled:!!prior?.enabled,version:prior?.version ?? 0};
      sql.exec('INSERT OR REPLACE INTO project_permit_sharing(project,enabled,version) VALUES(?,?,?)',projectId,+enabled,version);
      sql.exec('DELETE FROM project_permit_outbox WHERE project=?',projectId);
      // Publish older filings first on backfill. The directory counts only
      // the last published case for each comparable group in this home.
      if (enabled) sql.exec(`INSERT INTO project_permit_outbox(project,contributionId)
        SELECT project,contributionId FROM project_permit_cases WHERE project=? AND outcome IS NOT NULL ORDER BY rowid`,projectId);
      return {enabled,version};
    });
  }

  // One queue slot per case. Resolve its latest outcome at delivery time.
  function pendingPermitContributions(limit = 10) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid('Request 1–100 pending permit contributions.');
    return rows(`SELECT s.version AS consentVersion,c.contributionId,c.version,c.outcome
      FROM project_permit_outbox o JOIN project_permit_cases c USING(project,contributionId)
      JOIN project_permit_sharing s USING(project) WHERE o.project=? AND s.enabled=1
      ORDER BY o.ordinal LIMIT ?`,projectId,limit).map(row => ({...row,outcome:JSON.parse(row.outcome)}));
  }
  function acknowledgePermitContribution({consentVersion,contributionId,version}) {
    sql.exec(`DELETE FROM project_permit_outbox WHERE project=? AND contributionId=?
      AND EXISTS (SELECT 1 FROM project_permit_cases WHERE project=? AND contributionId=? AND version=?)
      AND EXISTS (SELECT 1 FROM project_permit_sharing WHERE project=? AND enabled=1 AND version=?)`,
      projectId,contributionId,projectId,contributionId,version,projectId,consentVersion);
  }
  return {getPermitCase,listPermitCases,recordPermitEvent,setPermitSharing,requestPermitSync,hasPendingPermitWork,pendingPermitContributions,acknowledgePermitContribution};
}

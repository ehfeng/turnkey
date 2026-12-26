import {canonical, projectError, required} from '../shared/project.mjs';

function text(value, field, limit = 2048, optional = false) {
  if (value === undefined && optional) return '';
  if (typeof value !== 'string' || value.length > limit || value.includes('\0') || (!optional && !value.trim()))
    throw projectError(400, 'invalid_proposal', 'Supply a valid '+field+' (up to '+limit+' characters).');
  return value.trim();
}

// A plan pins an exact candidate. Keep just the review metadata here, so listing
// proposals never loads the geometry or makes it part of a public fork response.
// Writes are synchronous inside the caller's project or fork transaction.
export function proposalHistory({sql, projectId, makeId, now, first, rows, missing, checkWriter}) {
  sql.exec(`CREATE TABLE IF NOT EXISTS project_proposals(
    ordinal INTEGER PRIMARY KEY, project TEXT NOT NULL, plan TEXT NOT NULL, thread TEXT NOT NULL, document TEXT NOT NULL,
    UNIQUE(project,plan))`);
  sql.exec(`CREATE TABLE IF NOT EXISTS project_proposal_comments(
    ordinal INTEGER PRIMARY KEY, project TEXT NOT NULL, thread TEXT NOT NULL, document TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS project_decisions(
    ordinal INTEGER PRIMARY KEY, project TEXT NOT NULL, id TEXT NOT NULL, thread TEXT NOT NULL, supersedes TEXT, document TEXT NOT NULL,
    UNIQUE(project,id), UNIQUE(project,thread), UNIQUE(project,supersedes))`);

  const summaries = `SELECT p.document, d.id AS decisionId,
      json_extract(d.document,'$.outcome') AS outcome,
      s.head AS sourceHead, t.head AS targetHead,
      (SELECT last.plan FROM project_proposals last WHERE last.project=p.project AND last.thread=p.thread
       ORDER BY last.ordinal DESC LIMIT 1) AS currentPlanId
    FROM project_proposals p
    LEFT JOIN project_decisions d ON d.project=p.project AND d.thread='branch:'||p.thread
    LEFT JOIN project_branches s ON s.project=p.project AND s.name=json_extract(p.document,'$.sourceBranch')
    LEFT JOIN project_branches t ON t.project=p.project AND t.name=json_extract(p.document,'$.targetBranch')
    WHERE p.project=?`;
  sql.exec('CREATE INDEX IF NOT EXISTS project_proposal_history ON project_proposals(project,thread)');
  sql.exec('CREATE INDEX IF NOT EXISTS project_comment_history ON project_proposal_comments(project,thread)');
  function describe(row) {
    const p = JSON.parse(row.document);
    if (row.currentPlanId !== p.planId) return {...p,status:'superseded',currentPlanId:row.currentPlanId};
    if (row.decisionId) return {...p,status:row.outcome,decisionId:row.decisionId};
    const stale = p.sourceHeadRevisionId !== row.sourceHead || p.targetHeadRevisionId !== row.targetHead;
    return {...p,status:stale ? 'stale' : 'open'};
  }
  function listProposals() {
    return rows(summaries+' ORDER BY p.ordinal DESC',projectId).map(describe);
  }
  function find(planId) {
    const row = first(summaries+' AND p.plan=?',projectId,required(planId,'proposal plan ID'));
    if (!row) {
      // Old plans are still readable. They may have been merged before this
      // release, so don't invent an open proposal or a retrospective decision.
      if (first('SELECT 1 FROM project_merge_plans WHERE project=? AND id=?',projectId,planId))
        throw projectError(409,'proposal_review_required','This plan predates proposals. Use prepare_merge to review the current branches.');
      throw missing('Proposal');
    }
    return describe(row);
  }
  function getProposal(planId) {
    const proposal = find(planId);
    const comments = rows('SELECT document FROM project_proposal_comments WHERE project=? AND thread=? ORDER BY ordinal',
      projectId,proposal.proposalId).map(row=>JSON.parse(row.document));
    return {...proposal,comments};
  }
  function checkOpen(proposal) {
    if (!['open','stale'].includes(proposal.status))
      throw projectError(409,'proposal_closed','This proposal version has already been decided or superseded.');
  }
  function submit(plan, op, roomIds) {
    const {id:planId,sourceBranch,targetBranch,sourceHeadRevisionId,targetHeadRevisionId,
      baseRevisionId,actor,createdAt,previousPlanId} = plan;
    const prior = previousPlanId == null ? null : find(previousPlanId);
    if (prior) {
      checkOpen(prior);
      if (prior.targetBranch !== targetBranch)
        throw projectError(409,'proposal_target_changed','Use a new proposal for a different target branch.');
    }
    const title = op.title === undefined ? (prior?.title ?? sourceBranch+' into '+targetBranch) : text(op.title,'title',120);
    const description = op.description === undefined ? prior?.description : text(op.description,'description',2048,true);
    const proposal = {projectId,planId,proposalId:prior?.proposalId ?? planId,title,
      ...(description && {description}),sourceBranch,targetBranch,sourceHeadRevisionId,targetHeadRevisionId,
      baseRevisionId,previousPlanId,actor,createdAt,roomIds};
    sql.exec('INSERT INTO project_proposals VALUES(NULL,?,?,?,?)',projectId,planId,proposal.proposalId,canonical(proposal));
    return proposal;
  }
  function comment({planId,actor,message}) {
    const p = find(planId);
    checkOpen(p);
    const entry = {planId,actor,createdAt:now(),message:text(message,'comment')};
    sql.exec('INSERT INTO project_proposal_comments VALUES(NULL,?,?,?)',projectId,p.proposalId,canonical(entry));
    return entry;
  }

  const decisions = `SELECT d.document, newer.id AS supersededById FROM project_decisions d
    LEFT JOIN project_decisions newer ON newer.project=d.project AND newer.supersedes=d.id
    WHERE d.project=?`;
  const read = row => ({...JSON.parse(row.document),...(row.supersededById && {supersededById:row.supersededById})});
  function getDecision(id) {
    const row = first(decisions+' AND d.id=?',projectId,required(id,'decision ID'));
    if (!row) throw missing('Decision');
    return read(row);
  }
  function listDecisions() {
    return rows(decisions+' ORDER BY d.ordinal DESC',projectId).map(read);
  }
  function record(thread, evidence, {actor,outcome,summary,rationale,supersedesDecisionId}, id=makeId()) {
    if (!['accepted','declined'].includes(outcome)) throw projectError(400,'invalid_proposal','Invalid outcome.');
    if (supersedesDecisionId !== undefined) {
      const prior = getDecision(supersedesDecisionId);
      checkWriter(prior.targetBranch ?? 'main',actor);
      if (prior.supersededById) throw projectError(409,'decision_superseded','That decision has already been superseded.');
    }
    const why = text(rationale,'rationale',2048,true);
    const decision = {id,projectId,createdAt:now(),actor,outcome,summary:text(summary,'decision summary'),
      ...(why && {rationale:why}),...(supersedesDecisionId && {supersedesDecisionId}),...evidence};
    sql.exec('INSERT INTO project_decisions VALUES(NULL,?,?,?,?,?)',projectId,id,thread,supersedesDecisionId ?? null,canonical(decision));
    return decision;
  }
  function decide(op,outcome,id,mergedRevisionId) {
    const p = find(op.planId);
    checkOpen(p);
    checkWriter(p.targetBranch,op.actor);
    const {proposalId,planId,title,sourceBranch,targetBranch,baseRevisionId,sourceHeadRevisionId,targetHeadRevisionId,roomIds}=p;
    return record('branch:'+proposalId,{origin:'branch',proposalId,planId,title,sourceBranch,targetBranch,
      baseRevisionId,sourceHeadRevisionId,targetHeadRevisionId,roomIds,...(mergedRevisionId && {mergedRevisionId})},
      {...op,outcome},id);
  }
  function recordForkDecision({actor,outcome,summary,rationale,...evidence}) {
    return record('fork:'+evidence.requestId,{origin:'fork',...evidence},{actor,outcome,summary,rationale});
  }
  return {submit,comment,decide,getProposal,listProposals,getDecision,listDecisions,recordForkDecision};
}

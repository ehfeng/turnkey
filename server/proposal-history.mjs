import {decisionHistory} from './decision-history.mjs';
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
export function proposalHistory(options) {
  const {sql, projectId, now, first, rows, missing, checkWriter, getRevision, getMergePlan} = options;
  const {getDecision,listDecisions,relatedDecisions,record} = decisionHistory(options);
  sql.exec(`CREATE TABLE IF NOT EXISTS project_proposals(
    ordinal INTEGER PRIMARY KEY, project TEXT NOT NULL, plan TEXT NOT NULL, thread TEXT NOT NULL, document TEXT NOT NULL,
    UNIQUE(project,plan))`);
  sql.exec(`CREATE TABLE IF NOT EXISTS project_proposal_comments(
    ordinal INTEGER PRIMARY KEY, project TEXT NOT NULL, thread TEXT NOT NULL, document TEXT NOT NULL)`);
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
    return {...proposal,comments,relatedDecisions:relatedDecisions(proposal)};
  }
  function checkOpen(proposal) {
    if (!['open','stale'].includes(proposal.status))
      throw projectError(409,'proposal_closed','This proposal version has already been decided or superseded.');
  }
  function submit(plan, op, scope) {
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
      baseRevisionId,previousPlanId,actor,createdAt,...scope};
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

  function decide(op,outcome,id,mergedRevisionId) {
    const p = find(op.planId);
    checkOpen(p);
    checkWriter(p.targetBranch,op.actor);
    const {proposalId,planId,title,sourceBranch,targetBranch,baseRevisionId,sourceHeadRevisionId,targetHeadRevisionId,roomIds,objectIds=[],wideRoomIds=[]}=p;
    return record('branch:'+proposalId,{origin:'branch',proposalId,planId,title,sourceBranch,targetBranch,
      baseRevisionId,sourceHeadRevisionId,targetHeadRevisionId,...(mergedRevisionId && {mergedRevisionId})},
      {...op,outcome},{roomIds,objectIds,wideRoomIds},()=>{
        const plan = getMergePlan(p.planId);
        const states = [getRevision(targetHeadRevisionId).state, plan.candidate];
        if (plan.conflicts.length) states.push(getRevision(sourceHeadRevisionId).state,getRevision(baseRevisionId).state);
        return states;
      },id);
  }
  function recordForkDecision(evidence,op,scope,states) {
    return record('fork:'+evidence.requestId,{origin:'fork',...evidence},op,scope,()=>states);
  }
  return {submit,comment,decide,getProposal,listProposals,getDecision,listDecisions,relatedDecisions,recordForkDecision};
}

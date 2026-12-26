import {decisionScope} from './decision-scope.mjs';
import {applyDesignSelection, designChanges, editDesign, publicDesign, selectDesign} from '../shared/design-changes.mjs';
import {mergeProjectStates} from '../shared/project-merge.mjs';
import {canonical, equal, hasProjectSource, projectError} from '../shared/project.mjs';
import {createDesignEventLog} from './design-request-events.mjs';
import {designRequestAction} from './design-request-tools.mjs';

const fail = (status, code, message, details) => {throw projectError(status, code, message, details);};
const missing = what => fail(404, 'design_request_not_found', `${what} is unavailable.`);
const conflict = (code, message) => fail(409, code, message);
const dailyContributorLimits = new Map([
  ['fork_design', 10], ['edit_design_fork', 150], ['submit_design_request', 20], ['review_design_request', 40],
]);

function text(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    fail(400, 'invalid_design_request', `${label} must be between 1 and ${max} characters.`);
  }
  return value.trim();
}

const decisionFields = ['choices','supersedesDecisionIds','supersedesChoiceIds'];
function decisionNotes(args) {
  const {summary,rationale = ''} = args;
  const decision = {summary:text(summary, 2048, 'Decision summary')};
  if (typeof rationale !== 'string' || rationale.length > 2048 || rationale.includes('\0'))
    fail(400, 'invalid_design_request', 'Provide up to 2048 characters of rationale.');
  if (rationale.trim()) decision.rationale = rationale.trim();
  for (const key of decisionFields) if (args[key] !== undefined) decision[key] = args[key];
  return decision;
}

function expectVersion(actual, expected) {
  if (actual !== expected) conflict('stale_design_version', 'Reload the current version before submitting this action.');
}

function expectEditable(request) {
  if (!['open', 'changes_requested'].includes(request.status)) {
    conflict('design_request_closed', 'This proposal is no longer open.');
  }
}

function selectedChanges(base, after, ids, allowEmpty = false) {
  if (!Array.isArray(ids) || (!allowEmpty && !ids.length) || ids.length > 100 || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== 'string' || !id || id.length > 1100)) {
    fail(400, 'invalid_design_selection', 'Select between 1 and 100 distinct design changes.');
  }
  const state = selectDesign(base, after, ids);
  return {state, changes:designChanges(base, state)};
}

// Receipts refer to an immutable public snapshot. The returned change list
// already contains every changed row and the original human-readable details.
// Save an explicit order only when removing and re-adding an ID moved it.
const designTables = [['model','rooms'], ['model','walls'], ['model','openings'], ['design','instances']];
function changedRows(rows, changes, group) {
  const byId = new Map(rows.map(row => [row.id,row]));
  for (const {group:key, objectId, after} of changes) {
    if (key !== group) continue;
    if (after === null) byId.delete(objectId);
    else byId.set(objectId, after);
  }
  return byId;
}

function compactReceipt({state, base, ...result}, publicationId) {
  if (!state) return result;
  const order = {};
  if (base) {
    for (const [component,group] of designTables) {
      const rows = changedRows(base[component][group], result.changes, group);
      const actual = state[component][group];
      if ([...rows.keys()].some((id,i) => id !== actual[i].id)) order[group] = actual.map(row => row.id);
    }
  }
  return {format:'public-design-v1', publicationId, result, order};
}

export function createDesignRequests({sql, transaction, store, sourceAuthoring, onActivity, makeId = () => crypto.randomUUID(), now = Date.now}) {
  const project = store.projectId;
  const rows = (query, ...args) => [...sql.exec(query, project, ...args)];
  const first = (query, ...args) => rows(query, ...args)[0];
  sql.exec(`CREATE TABLE IF NOT EXISTS design_publications (
    project TEXT, id TEXT, revision TEXT NOT NULL, state TEXT NOT NULL, active INTEGER NOT NULL, PRIMARY KEY(project,id))`);
  sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS design_publication_active ON design_publications(project) WHERE active=1');
  sql.exec(`CREATE TABLE IF NOT EXISTS design_forks (
    project TEXT, id TEXT, author TEXT NOT NULL, publication TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY(project,id))`);
  sql.exec(`CREATE TABLE IF NOT EXISTS design_requests (
    project TEXT, id TEXT, author TEXT NOT NULL, publication TEXT NOT NULL, document TEXT NOT NULL, PRIMARY KEY(project,id))`);
  sql.exec(`CREATE TABLE IF NOT EXISTS design_request_submissions (
    project TEXT, request TEXT, version INTEGER, document TEXT NOT NULL, PRIMARY KEY(project,request,version))`);
  sql.exec(`CREATE TABLE IF NOT EXISTS design_request_reviews (
    project TEXT, id TEXT, document TEXT NOT NULL, PRIMARY KEY(project,id))`);
  sql.exec(`CREATE TABLE IF NOT EXISTS design_request_receipts (
    project TEXT, id TEXT, input TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(project,id))`);
  sql.exec(`CREATE TABLE IF NOT EXISTS design_request_limits (
    project TEXT, actor TEXT, action TEXT, day INTEGER NOT NULL, uses INTEGER NOT NULL, PRIMARY KEY(project,actor,action))`);
  const {append, ...eventLog} = createDesignEventLog({sql, projectId:project, now});

  function head() {
    const branch = 'main';
    const headRevisionId = store.listBranches().find(row => row.name === branch)?.headRevisionId ?? null;
    return {branch, headRevisionId};
  }

  function expectHead(expected) {
    const current = head();
    if (!current.headRevisionId || current.headRevisionId !== expected) {
      conflict('stale_design_head', 'The accepted design changed. Review its current revision before continuing.');
    }
    return current;
  }

  const activePublication = () => first('SELECT * FROM design_publications WHERE project=? AND active=1');
  function publication(id) {
    return first('SELECT * FROM design_publications WHERE project=? AND id=?', id) ?? missing('Published design');
  }

  function publicationView(row, owner) {
    const output = row ? {publicationId:row.id, state:JSON.parse(row.state)} : {publicationId:null};
    if (!owner) return output;
    return {...output, headRevisionId:head().headRevisionId, ...(row ? {revisionId:row.revision} : {})};
  }

  function forkRow(id, actorId) {
    return first('SELECT * FROM design_forks WHERE project=? AND id=? AND author=?', id, actorId) ?? missing('Design fork');
  }

  function forkView(row, includeState = true) {
    const fork = {forkId:row.id, version:row.version, publicationId:row.publication};
    if (!includeState) return fork;
    const base = JSON.parse(publication(row.publication).state), state = JSON.parse(row.state);
    return {...fork, base, state, changes:designChanges(base, state)};
  }

  function requestRow(id, actorId, owner) {
    const row = first('SELECT * FROM design_requests WHERE project=? AND id=? AND (author=? OR ?=1)', id, actorId, Number(owner));
    if (!row) missing('Proposal');
    return {...row, request:JSON.parse(row.document)};
  }

  function requestView(row) {
    const {state, changeIds, ...request} = row.request;
    const base = JSON.parse(publication(row.publication).state);
    return {...request, base, state, changes:designChanges(base, state)};
  }

  // Keep the selected changes, never the unsubmitted fork or private main.
  // A legacy submission has no reliable date. Archive it when it is replaced.
  function submission({version, title, description, createdAt = null, changes}) {
    return {version, title, description, createdAt, changes};
  }
  function requestDetail(row, owner) {
    const view = requestView(row);
    if (!owner) delete view.mergedRevisionId;
    const submissions = rows(`SELECT document FROM design_request_submissions
      WHERE project=? AND request=? ORDER BY version`, row.id).map(item => JSON.parse(item.document));
    if (submissions.at(-1)?.version !== view.version) submissions.push(submission(view));
    return {...view, submissions};
  }
  function archiveSubmission(view) {
    sql.exec('INSERT INTO design_request_submissions VALUES(?,?,?,?)',
      project, view.requestId, view.version, canonical(submission(view)));
  }

  function recordDecision(row, actor, outcome, notes, evidence = {}) {
    const {requestId, version, title, changeIds} = row.request;
    const base = publication(row.publication);
    // Compare exactly the submitted subset for a decline, and the actual
    // published revisions for an acceptance (including any source build).
    const before = evidence.mergedRevisionId ? store.getRevision(evidence.targetHeadRevisionId).state : JSON.parse(base.state);
    const after = evidence.mergedRevisionId ? store.getRevision(evidence.mergedRevisionId).state : row.request.state;
    const {createdAt} = store.recordForkDecision({requestId, version, title, changeIds, targetBranch:'main',
      baseRevisionId:base.revision,...evidence}, {actor,outcome,...notes},decisionScope(before,after),[before,after]);
    // Only the outcome is shared. The ledger ID, actor, rationale and
    // unpublished revisions belong to the private project.
    return {outcome, version, createdAt:Date.parse(createdAt)};
  }

  function saveRequest(row, request, operation) {
    sql.exec('UPDATE design_requests SET document=? WHERE project=? AND id=?', canonical(request), project, row.id);
    return operation.save(requestView({...row, request}), row.publication);
  }

  function createOperation(name, args, actorId) {
    const id = text(args.operationId, 256, 'Operation ID');
    const input = canonical({name, args, actorId});
    return {
      read() {
        const previous = first('SELECT input,result FROM design_request_receipts WHERE project=? AND id=?', id);
        if (!previous) return null;
        if (previous.input !== input) conflict('operation_reused', 'This operation ID identifies a different request or actor.');
        const receipt = JSON.parse(previous.result);
        if (receipt.format !== 'public-design-v1') return receipt; // Legacy full responses and unpublish.
        const {result, publicationId, order} = receipt;
        const base = JSON.parse(publication(publicationId).state);
        if (!result.changes) return {...result, state:base};
        const state = structuredClone(base);
        for (const [component,group] of designTables) {
          const rows = changedRows(state[component][group], result.changes, group);
          state[component][group] = order[group] ? order[group].map(id => rows.get(id)) : [...rows.values()];
        }
        return {...result, base, state};
      },
      save(result, publicationId = result.publicationId) {
        const receipt = compactReceipt(result, publicationId);
        sql.exec('INSERT INTO design_request_receipts VALUES(?,?,?,?)', project, id, input, canonical(receipt));
        // This transaction also covers source-backed merges. Receipt replays
        // never reach save, even when a retry arrives during a build.
        if (name === 'submit_design_request') append(args.requestId === undefined ? 'submit' : 'resubmit', result);
        if (name === 'review_design_request') append(args.action === 'decline' ? 'close' : args.action, result);
        if (name === 'merge_design_request') append('merge', result);
        return result;
      },
    };
  }

  function useContributorQuota(name, actorId) {
    const limit = dailyContributorLimits.get(name);
    if (!limit) return;
    const day = Math.floor(now() / 86_400_000);
    const row = first('SELECT day,uses FROM design_request_limits WHERE project=? AND actor=? AND action=?', actorId, name);
    const uses = row?.day === day ? row.uses + 1 : 1;
    if (uses > limit) fail(429, 'design_request_limit', 'You reached today’s limit for this design action. Try again tomorrow.');
    sql.exec(`INSERT INTO design_request_limits VALUES(?,?,?,?,?)
      ON CONFLICT(project,actor,action) DO UPDATE SET day=excluded.day,uses=excluded.uses`, project, actorId, name, day, uses);
  }

  function submit(args, actorId, operation) {
    const fork = forkView(forkRow(args.forkId, actorId));
    expectVersion(fork.version, args.expectedVersion);
    const {state} = selectedChanges(fork.base, fork.state, args.changeIds);
    const fields = {forkId:fork.forkId, state, changeIds:args.changeIds, createdAt:now(),
      title:text(args.title, 120, 'Title'), description:text(args.description, 2048, 'Description'), status:'open'};
    if (args.requestId !== undefined) {
      const row = requestRow(args.requestId, actorId, false);
      const prior = row.request;
      if (prior.forkId !== fork.forkId) fail(400, 'design_fork_mismatch', 'Submit the new version from the original fork.');
      expectVersion(prior.version, args.expectedRequestVersion);
      expectEditable(prior);
      if (prior.createdAt === undefined) archiveSubmission(requestView(row));
      const result = saveRequest(row, {...prior, ...fields, version:prior.version + 1}, operation);
      archiveSubmission(result);
      return result;
    }
    if (args.expectedRequestVersion !== undefined) fail(400, 'invalid_design_request', 'Include a request ID to submit a new version.');
    const request = {...fields, requestId:makeId(), version:1, comments:[]};
    sql.exec('INSERT INTO design_requests VALUES(?,?,?,?,?)', project, request.requestId, actorId, fork.publicationId, canonical(request));
    const result = requestView({publication:fork.publicationId, request});
    archiveSubmission(result);
    return operation.save(result, fork.publicationId);
  }

  function review(args, actor, owner, operation) {
    if (!['comment', 'request_changes', 'decline', 'close'].includes(args.action)) fail(400, 'invalid_design_review', 'Choose a review action.');
    const row = requestRow(args.requestId, actor.id, owner), {request} = row;
    expectVersion(request.version, args.expectedRequestVersion);
    expectEditable(request);
    const decline = args.action === 'close' || args.action === 'decline';
    if (!decline && decisionFields.some(key=>args[key] !== undefined))
      fail(400,'invalid_design_review','Only a decision can record or replace choices.');
    const status = decline ? 'closed' : args.action === 'request_changes' ? 'changes_requested' : request.status;
    const blank = args.message === undefined || (typeof args.message === 'string' && !args.message.trim() && args.message.length <= 2048);
    const message = decline && blank ? '' : text(args.message, 2048, 'Message');
    const comments = message ? [...request.comments, {message, author:owner ? 'Owner' : 'Contributor',
      version:request.version, createdAt:now()}] : request.comments;
    const result = {...request, status, comments};
    if (decline) result.decision = recordDecision(row, actor, 'declined', decisionNotes(args));
    return saveRequest(row, result, operation);
  }

  function openRequest(args, actorId) {
    const row = requestRow(args.requestId, actorId, true);
    expectVersion(row.request.version, args.expectedRequestVersion);
    if (row.request.status !== 'open') conflict('design_request_not_open', 'This proposal needs an open submission before it can be merged.');
    return row;
  }

  async function prepareMerge(args, context) {
    const row = openRequest(args, context.actor.id), published = publication(row.publication);
    const {branch, headRevisionId} = head();
    expectHead(headRevisionId);
    const original = store.getRevision(published.revision).state;
    const current = store.getRevision(headRevisionId).state;
    const proposed = applyDesignSelection(JSON.parse(published.state), row.request.state, row.request.changeIds, original);
    const {candidate, conflicts} = mergeProjectStates(original, current, proposed);
    if (conflicts.length) fail(409, 'design_request_conflicts', 'The proposed changes conflict with the current accepted design.', {
      conflicts:conflicts.map(({id, path, kind, entityId}) => ({id, path, kind, entityId})),
    });
    if (equal(current, candidate)) conflict('design_request_no_changes', 'The current design already includes these changes.');
    const reviewId = makeId(), plan = {branch, headRevisionId, actor:context.actor.id, requestId:row.id, version:row.request.version};
    const scope = decisionScope(current,candidate);
    let previewUrl;
    if (hasProjectSource(current)) {
      if (!sourceAuthoring) conflict('source_build_required', 'A verified source build service is required to merge this design.');
      const opened = await sourceAuthoring.open({branch, fromRevisionId:headRevisionId, operationId:`design-review.open:${reviewId}`}, context);
      const components = Object.fromEntries(['model', 'design', 'catalog', 'records'].filter(key =>
        !equal(current[key] ?? null, candidate[key] ?? null)).map(key => [key, candidate[key]]));
      const draft = await sourceAuthoring.replaceInputs({workingCopyId:opened.workingCopyId, expectedDraftVersion:opened.draftVersion,
        components, operationId:`design-review.inputs:${reviewId}`}, context);
      const report = await sourceAuthoring.review({workingCopyId:draft.workingCopyId, draftVersion:draft.draftVersion}, context);
      if (report.diagnostics.length) fail(409, 'placement_validation_failed', 'Resolve the design validation errors before merging.', {diagnostics:report.diagnostics});
      const summary = (items, fallback) => (items?.join('. ') || fallback).slice(0, 2048);
      const summaries = report.roomIds.map(roomId => ({roomId, text:summary(report.byRoom[roomId], row.request.title)}));
      if (report.shared) summaries.push({roomId:null, text:summary(report.globalChanges, row.request.title)});
      plan.source = {workingCopyId:draft.workingCopyId, expectedDraftVersion:draft.draftVersion,
        reportId:report.reportId, intent:row.request.title, summaries};
      // The verified build may also change a room outside the typed edit.
      const builtRooms = report.changes.filter(change=>change.kind==='geometry' && !change.path).flatMap(change=>change.roomIds);
      for (const key of ['roomIds','wideRoomIds']) scope[key] = [...new Set([...scope[key],...builtRooms])].sort();
      previewUrl = report.viewerUrl;
    } else {
      store.validateCommitCandidate({branch, expectedHeadRevisionId:headRevisionId, state:candidate});
      plan.candidate = candidate;
    }
    return transaction(() => {
      openRequest(args, context.actor.id);
      expectHead(headRevisionId);
      sql.exec('INSERT INTO design_request_reviews VALUES(?,?,?)', project, reviewId, canonical(plan));
      const base = publicDesign(current), state = publicDesign(candidate, current);
      return {headRevisionId, reviewId, base, state, changes:designChanges(base, state),
        ...scope, relatedDecisions:store.relatedDecisions(scope), ...(previewUrl ? {previewUrl} : {})};
    });
  }

  async function merge(args, context) {
    const operation = createOperation('merge_design_request', args, context.actor.id);
    const replay = operation.read();
    if (replay) return replay;
    const notes = decisionNotes(args);
    const retained = first('SELECT document FROM design_request_reviews WHERE project=? AND id=?', args.reviewId);
    const plan = retained && JSON.parse(retained.document);
    if (!plan || plan.actor !== context.actor.id || plan.requestId !== args.requestId ||
        plan.version !== args.expectedRequestVersion || plan.headRevisionId !== args.expectedHeadRevisionId) {
      conflict('stale_design_review', 'Review this exact submission against the current design before merging.');
    }
    function ready() {
      const row = openRequest(args, context.actor.id);
      if (expectHead(plan.headRevisionId).branch !== plan.branch) {
        conflict('stale_design_head', 'The accepted design branch changed. Prepare the merge again.');
      }
      return row;
    }
    function finish(receipt) {
      const row = requestRow(args.requestId, context.actor.id, true);
      const decision = recordDecision(row, context.actor, 'accepted', notes, {
        mergedRevisionId:receipt.revisionId, targetHeadRevisionId:plan.headRevisionId, reviewId:args.reviewId,
      });
      return saveRequest(row, {...row.request, status:'merged', mergedRevisionId:receipt.revisionId, decision}, operation);
    }
    const operationId = `design-request.merge:${args.operationId}`;
    if (plan.source) {
      if (!sourceAuthoring) conflict('source_build_required', 'A verified source build service is required to merge this design.');
      ready();
      await sourceAuthoring.commit({...plan.source, expectedHeadRevisionId:plan.headRevisionId, operationId}, context, {
        beforePublish:ready,
        afterPublish:finish,
      });
      return operation.read();
    }
    return transaction(() => {
      const previous = operation.read();
      if (previous) return previous;
      const row = ready();
      const receipt = store.commit({branch:plan.branch, actor:context.actor, operationId, expectedHeadRevisionId:plan.headRevisionId,
        message:row.request.title, state:plan.candidate});
      return finish(receipt);
    });
  }

  async function apply(name, args, context = {}) {
    const actorId = context.actor?.id, owner = Boolean(actorId && context.owner === true);
    if (name === 'get_public_design') return publicationView(activePublication(), owner);
    if (typeof actorId !== 'string' || !actorId) fail(401, 'design_sign_in_required', 'Sign in to work on a proposal.');
    if (['publish_design', 'unpublish_design', 'prepare_design_merge', 'merge_design_request'].includes(name) && !owner) {
      fail(403, 'design_owner_required', 'Only the project owner can publish or merge designs.');
    }
    if (name === 'review_design_request') {
      if (!owner && args.action !== 'comment') fail(403, 'design_owner_required', 'Only the project owner can review this design request.');
      // A receipt from a former owner does not grant access to another author's request.
      requestRow(args.requestId, actorId, owner);
    }
    switch (name) {
      case 'list_design_forks': return {forks:rows('SELECT id,version,publication FROM design_forks WHERE project=? AND author=? ORDER BY rowid DESC', actorId)
        .map(row => forkView(row, false))};
      case 'get_design_fork': return forkView(forkRow(args.forkId, actorId));
      case 'preview_design_request': {
        const {version, base, state} = forkView(forkRow(args.forkId, actorId));
        expectVersion(version, args.expectedVersion);
        return {base, ...selectedChanges(base, state, args.changeIds, true)};
      }
      case 'list_design_requests': {
        const requests = rows(`SELECT json_remove(document,'$.state','$.changeIds') AS summary FROM design_requests
          WHERE project=? AND (author=? OR ?=1) ORDER BY rowid DESC`, actorId, Number(owner)).map(row => JSON.parse(row.summary));
        if (!owner) for (const request of requests) delete request.mergedRevisionId;
        return {requests};
      }
      case 'get_design_request': return requestDetail(requestRow(args.requestId, actorId, owner), owner);
      case 'prepare_design_merge': return prepareMerge(args, context);
      case 'merge_design_request': return merge(args, context);
    }
    const operation = createOperation(name, args, actorId);
    return transaction(() => {
      const previous = operation.read();
      if (previous) return previous;
      if (!owner) useContributorQuota(name, actorId);
      switch (name) {
        case 'publish_design': {
          expectHead(args.expectedHeadRevisionId);
          const current = activePublication();
          if (current?.revision === args.expectedHeadRevisionId) return operation.save(publicationView(current, owner));
          const revision = store.getRevision(args.expectedHeadRevisionId);
          if (revision.completeness !== 'complete') conflict('incomplete_public_design', 'Publish a complete design revision.');
          const state = canonical(publicDesign(revision.state)), id = makeId();
          sql.exec('UPDATE design_publications SET active=0 WHERE project=? AND active=1', project);
          sql.exec('INSERT INTO design_publications VALUES(?,?,?,?,1)', project, id, revision.id, state);
          return operation.save(publicationView({id, state, revision:revision.id}, owner));
        }
        case 'unpublish_design': {
          if (activePublication()?.id !== args.publicationId) conflict('stale_public_design', 'The public design changed. Reload before unpublishing.');
          sql.exec('UPDATE design_publications SET active=0 WHERE project=? AND id=?', project, args.publicationId);
          return operation.save(publicationView(null, owner));
        }
        case 'fork_design': {
          const active = activePublication();
          if (!active || active.id !== args.publicationId) missing('Published design');
          const row = {id:makeId(), version:1, publication:active.id, state:active.state};
          sql.exec('INSERT INTO design_forks VALUES(?,?,?,?,?,?)', project, row.id, actorId, row.publication, row.version, row.state);
          return operation.save(forkView(row));
        }
        case 'edit_design_fork': {
          const row = forkRow(args.forkId, actorId);
          expectVersion(row.version, args.expectedVersion);
          if (!Array.isArray(args.edits) || !args.edits.length || args.edits.length > 100) {
            fail(400, 'invalid_design_edits', 'Supply between 1 and 100 design edits.');
          }
          const state = canonical(editDesign(JSON.parse(row.state), args.edits));
          const version = row.version + 1;
          sql.exec('UPDATE design_forks SET state=?,version=? WHERE project=? AND id=?', state, version, project, row.id);
          return operation.save(forkView({...row, state, version}));
        }
        case 'submit_design_request': return submit(args, actorId, operation);
        case 'review_design_request': return review(args, context.actor, owner, operation);
        default: fail(404, 'unknown_design_request_action', 'This proposal action is unavailable.');
      }
    });
  }

  async function execute(name, args, context) {
    name = designRequestAction(name);
    const result = await apply(name, args, context);
    // Wake readers after commit. A receipt replay can repair an interrupted
    // alarm schedule without appending another occurrence.
    if (['submit_design_request','review_design_request','merge_design_request'].includes(name)) await onActivity?.();
    return result;
  }
  return {execute, eventLog};
}

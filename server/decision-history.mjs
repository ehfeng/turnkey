import {canonical, projectError, required} from '../shared/project.mjs';
import {decisionObjects, objectRooms} from './decision-scope.mjs';

function invalid(message) {
  throw projectError(400,'invalid_proposal',message);
}

function notes({summary,rationale = ''}) {
  if (typeof summary !== 'string' || !summary.trim() || summary.length > 2048 || summary.includes('\0'))
    invalid('Provide a nonblank decision or choice summary up to 2048 characters.');
  if (typeof rationale !== 'string' || rationale.length > 2048 || rationale.includes('\0'))
    invalid('Provide up to 2048 characters of rationale.');
  return {summary:summary.trim(),...(rationale.trim() && {rationale:rationale.trim()})};
}

function ids(values,field) {
  if (values === undefined) return [];
  if (!Array.isArray(values) || !values.length || values.length > 100 || new Set(values).size !== values.length)
    invalid('Supply 1 to 100 distinct IDs in '+field+'.');
  return values.map(id=>required(id,field));
}

const sorted = values => [...new Set(values)].sort();
const parts = decision => decision.choices ?? [decision];
const priorDecisions = d => d.supersedesDecisionIds ?? (d.supersedesDecisionId ? [d.supersedesDecisionId] : []);
const priorChoices = d => [...(d.supersedesChoiceIds ?? []),...(d.choices ?? []).flatMap(c=>c.supersedesChoiceIds ?? [])];

// Restrict explicit references to the reviewed states. This also covers an
// object being removed, and a proposed object that never made it into main.
function choiceScope(choice,scope,objects,states) {
  if (choice.roomIds === undefined && choice.objectIds === undefined) return scope;
  const roomIds = ids(choice.roomIds,'roomIds');
  const objectIds = ids(choice.objectIds,'objectIds');
  for (const room of roomIds) {
    if (!objects.get(room)?.has(room) && !scope.roomIds.includes(room))
      invalid('Unknown room in the reviewed design: '+room);
  }
  const locations = [];
  for (const object of objectIds) {
    if (objects.has(object)) {
      locations.push(...objects.get(object));
      continue;
    }
    const rooms = states.flatMap(state=>objectRooms(state,object,objects));
    if (!rooms.length) invalid('Unknown object in the reviewed design: '+object+'. Use a known room ID for room-wide source changes.');
    locations.push(...rooms);
  }
  return {roomIds:sorted([...roomIds,...locations]),objectIds:sorted(objectIds)};
}

function matchesScope({roomIds=[],objectIds=[],wideRoomIds=[]}) {
  const rooms = new Set(roomIds), objects = new Set(objectIds), broad = new Set(wideRoomIds);
  return choice => {
    if (choice.supersededById) return false;
    if (choice.objectIds?.some(id=>objects.has(id))) return true;
    // Room reads and coarse source builds have no finer-grained evidence.
    // For two precise edits in one room require an actual object overlap.
    return choice.roomIds?.some(id=>rooms.has(id) &&
      (!objects.size || !choice.objectIds?.length || broad.has(id) || choice.wideRoomIds?.includes(id)));
  };
}

export function decisionHistory({sql,projectId,makeId,now,missing,checkWriter}) {
  sql.exec(`CREATE TABLE IF NOT EXISTS project_decisions(
    ordinal INTEGER PRIMARY KEY, project TEXT NOT NULL, id TEXT NOT NULL, thread TEXT NOT NULL, supersedes TEXT, document TEXT NOT NULL,
    UNIQUE(project,id), UNIQUE(project,thread), UNIQUE(project,supersedes))`);

  // Read the project newest first. A replacement always points backwards,
  // including when several choices have since been replaced independently.
  // Never mutate a previous record or reactivate it on a later replacement.
  function* history() {
    const decisions = new Map(), choices = new Map();
    for (const {document} of sql.exec('SELECT document FROM project_decisions WHERE project=? ORDER BY ordinal DESC',projectId)) {
      const d = JSON.parse(document);
      if (decisions.has(d.id)) d.supersededById = decisions.get(d.id);
      for (const choice of d.choices ?? []) {
        const replaced = choices.get(choice.id) ?? d.supersededById;
        if (replaced) choice.supersededById = replaced;
      }
      for (const id of priorDecisions(d)) decisions.set(id,d.id);
      for (const id of priorChoices(d)) choices.set(id,d.id);
      yield d;
    }
  }

  function getDecision(id) {
    required(id,'decision ID');
    for (const d of history()) if (d.id === id) return d;
    throw missing('Decision');
  }

  function listDecisions({roomId,objectId,branch,outcome} = {}) {
    return [...history()].filter(d =>
      (!branch || (d.targetBranch ?? 'main') === branch) && (!outcome || d.outcome === outcome) &&
      parts(d).some(c=>(!roomId || c.roomIds?.includes(roomId)) && (!objectId || c.objectIds?.includes(objectId))));
  }

  function relatedDecisions(scope) {
    if (!scope.roomIds?.length && !scope.objectIds?.length) return [];
    const matches = matchesScope(scope);
    const result = [];
    for (const d of history()) {
      if (d.supersededById || (scope.proposalId && scope.proposalId === d.proposalId)) continue;
      const matched = parts(d).filter(matches);
      if (!matched.length) continue;
      if (d.choices && matched.length < d.choices.length) {
        d.partialChoices = true;
        d.choices = matched;
      }
      result.push(d);
    }
    return result;
  }

  function checkReplacements(decision) {
    const whole = priorDecisions(decision), individual = priorChoices(decision);
    if (!whole.length && !individual.length) return;
    const pending = new Set(whole), selected = new Set(individual);
    if (selected.size !== individual.length) invalid('Replace each choice only once.');
    function check(d,part) {
      checkWriter(d.targetBranch ?? 'main',decision.actor);
      if (part.supersededById || (part.choices && part.choices.every(c=>c.supersededById)))
        throw projectError(409,'decision_superseded','That decision or choice has already been superseded.');
    }
    for (const d of history()) {
      const all = pending.delete(d.id);
      if (all) check(d,d);
      for (const choice of d.choices ?? []) {
        if (!selected.delete(choice.id)) continue;
        if (all) invalid('Choose either the whole decision or its individual choices.');
        check(d,choice);
      }
      if (!pending.size && !selected.size) return;
    }
    throw missing(pending.size ? 'Decision' : 'Choice');
  }

  function record(thread,evidence,op,scope,loadStates,id=makeId()) {
    const {actor,outcome,choices,supersedesDecisionId} = op;
    if (!['accepted','declined'].includes(outcome)) invalid('Invalid outcome.');
    const decision = {id,projectId,createdAt:now(),actor,outcome,...notes(op),...evidence,...scope};
    if (supersedesDecisionId !== undefined) {
      if (op.supersedesDecisionIds !== undefined) invalid('Use supersedesDecisionIds alone to replace multiple decisions.');
      decision.supersedesDecisionId = required(supersedesDecisionId,'decision ID');
    }
    if (op.supersedesDecisionIds !== undefined) decision.supersedesDecisionIds = ids(op.supersedesDecisionIds,'supersedesDecisionIds');
    if (op.supersedesChoiceIds !== undefined) decision.supersedesChoiceIds = ids(op.supersedesChoiceIds,'supersedesChoiceIds');
    if (choices !== undefined) {
      if (!Array.isArray(choices) || !choices.length || choices.length > 50) invalid('Provide 1 to 50 choices.');
      const states = loadStates(), objects = decisionObjects(...states);
      decision.choices = choices.map(choice=>{
        if (!choice || typeof choice !== 'object') invalid('Supply a choice summary.');
        return {id:makeId(),...notes(choice),...choiceScope(choice,scope,objects,states),
          ...(choice.supersedesChoiceIds !== undefined && {supersedesChoiceIds:ids(choice.supersedesChoiceIds,'supersedesChoiceIds')})};
      });
    }
    checkReplacements(decision);
    sql.exec('INSERT INTO project_decisions VALUES(NULL,?,?,?,?,?)',projectId,id,thread,supersedesDecisionId ?? null,canonical(decision));
    return decision;
  }
  return {record,getDecision,listDecisions,relatedDecisions};
}

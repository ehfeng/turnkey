import {projectError} from '../shared/project.mjs';
import {renovationLimits, scheduleRenovation} from '../shared/renovation.mjs';
import {applySiteUpdate} from '../shared/renovation-forecast.mjs';

function invalid(message) {
  throw projectError(400,'invalid_renovation',message);
}

const forecastFields = ['labor','activeDays','openings','bookedOn','expectedDelivery','uncertainty'];

// A viewer with an older task editor must not silently discard observations.
function checkReplacement(current, tasks) {
  const byId = new Map(current.map(task => [task.id,task]));
  for (const task of tasks) {
    const prior = byId.get(task.id);
    if (!prior) continue;
    for (const field of forecastFields) {
      if (field === 'activeDays' && task.done === false) continue;
      if (Object.hasOwn(prior,field) && !Object.hasOwn(task,field))
        invalid('Keep '+field+' on '+task.id+' or explicitly clear it with save_renovation.');
    }
  }
}

function editTasks(tasks, edits, today) {
  if (!Array.isArray(edits) || !edits.length || edits.length > renovationLimits.tasks ||
      new TextEncoder().encode(JSON.stringify(edits)).length > renovationLimits.bytes)
    invalid('Supply a nonempty batch of up to '+renovationLimits.tasks+' edits within the schedule size limit.');
  const result = new Map(tasks.map(task => [task.id,task]));
  const seen = new Set();
  for (const edit of edits) {
    if (!edit || typeof edit.id !== 'string' || seen.has(edit.id) || Object.keys(edit).length < 2)
      invalid('Provide one change per task ID.');
    seen.add(edit.id);
    if (Object.hasOwn(edit,'remove')) {
      if (edit.remove !== true || Object.keys(edit).length !== 2 || !result.delete(edit.id))
        invalid('To remove an existing task, provide only its ID and remove set to true.');
      continue;
    }
    const task = {...result.get(edit.id), ...edit};
    for (const field of ['due',...forecastFields]) if (edit[field] === null) delete task[field];
    if (edit.done === false) {
      if (!Object.hasOwn(edit,'completedOn')) delete task.completedOn;
      if (!Object.hasOwn(edit,'activeDays')) delete task.activeDays;
    }
    if (edit.done === true && !Object.hasOwn(task,'completedOn')) task.completedOn = today;
    result.set(edit.id,task);
  }
  // Validate dependencies on the final graph so a batch can add a predecessor
  // after its successor or unlink and remove a task in either order.
  return [...result.values()];
}

// A home has a single live schedule independent of design branches and restores.
// Store the exact task inputs. The forecast changes with each day's unfinished work.
export function createProjectRenovation({sql, projectId, operation, emit, now}) {
  sql.exec(`CREATE TABLE IF NOT EXISTS project_renovations (
    project TEXT NOT NULL, version INTEGER NOT NULL, tasks TEXT NOT NULL, PRIMARY KEY(project,version))`);

  // Keep the original table readable on upgrade. The operation receipt owns
  // the frozen explanation. A later manual edit carries its reference forward.
  sql.exec(`CREATE TABLE IF NOT EXISTS project_renovation_saves (
    project TEXT NOT NULL, version INTEGER NOT NULL, savedOn TEXT NOT NULL, latestUpdateId TEXT,
    PRIMARY KEY(project,version))`);
  // Targets belong to exact versions. A missing row means no target, including
  // on pre-range plans, so neither existing snapshot table needs a migration.
  sql.exec(`CREATE TABLE IF NOT EXISTS project_renovation_targets (
    project TEXT NOT NULL, version INTEGER NOT NULL, targetFinish TEXT NOT NULL,
    PRIMARY KEY(project,version))`);
  const snapshot = `SELECT version,tasks,savedOn,latestUpdateId,targetFinish FROM project_renovations
    LEFT JOIN project_renovation_saves USING(project,version)
    LEFT JOIN project_renovation_targets USING(project,version) WHERE project=?`;

  function latest(expected) {
    const [row] = sql.exec(snapshot+' ORDER BY version DESC LIMIT 1',projectId);
    const version = row?.version ?? 0;
    if (expected !== undefined && version !== expected)
      throw projectError(409,'stale_renovation_version','The renovation plan changed. Reload it before saving.',{version});
    return row ? {...row,targetFinish:row.targetFinish ?? undefined,tasks:JSON.parse(row.tasks)} : {version,tasks:[],latestUpdateId:null};
  }
  function save(op, tasks, today, latestUpdateId, targetFinish) {
    const version = op.expectedVersion + 1;
    sql.exec('INSERT INTO project_renovations(project,version,tasks) VALUES(?,?,?)',projectId,version,JSON.stringify(tasks));
    sql.exec('INSERT INTO project_renovation_saves(project,version,savedOn,latestUpdateId) VALUES(?,?,?,?)',
      projectId,version,today,latestUpdateId);
    if (targetFinish) sql.exec('INSERT INTO project_renovation_targets(project,version,targetFinish) VALUES(?,?,?)',
      projectId,version,targetFinish);
    emit('project.renovation_saved',op.operationId,op.actor,null,null,null,{version});
    return version;
  }
  function plan({version,tasks,latestUpdateId,targetFinish}, today, schedule = scheduleRenovation(tasks,today,targetFinish)) {
    const result = {version,tasks,schedule,...(targetFinish && {targetFinish})};
    if (latestUpdateId) {
      const [row] = sql.exec('SELECT result FROM project_operations WHERE project=? AND id=?',projectId,latestUpdateId);
      result.latestUpdate = JSON.parse(row.result);
    }
    return result;
  }
  function getRenovation() {
    return plan(latest(),now().slice(0,10));
  }
  function saveRenovation(input) {
    let saved;
    const receipt = operation('save_renovation',input,op => {
      const replace = Object.hasOwn(op,'tasks'), edit = Object.hasOwn(op,'edits');
      if (!Number.isSafeInteger(op.expectedVersion) || op.expectedVersion < 0 ||
          (replace && edit) || (!replace && !edit && !Object.hasOwn(op,'targetFinish')))
        invalid('Supply the current version and a task change or project target.');
      const current = latest(op.expectedVersion);
      const today = now().slice(0,10);
      const targetFinish = Object.hasOwn(op,'targetFinish') ? op.targetFinish ?? undefined : current.targetFinish;
      let tasks = edit ? editTasks(current.tasks,op.edits,today) : current.tasks;
      if (replace) {
        if (!Array.isArray(op.tasks)) invalid('Supply the complete list of tasks.');
        // Null is an explicit clear. An omitted field from an older viewer
        // still fails the replacement check below.
        tasks = op.tasks.map(task=>{
          if (task?.uncertainty !== null) return task;
          const {uncertainty,...rest} = task;
          return rest;
        });
      }
      const schedule = scheduleRenovation(tasks,today,targetFinish);
      if (replace) checkReplacement(current.tasks,op.tasks);
      const version = save(op,tasks,today,current.latestUpdateId,targetFinish);
      saved = plan({version,tasks,latestUpdateId:current.latestUpdateId,targetFinish},today,schedule);
      return {version,today};
    });
    if (saved) return saved;
    // Replay the original forecast, including after another editor saves or the
    // date rolls over, without duplicating the whole graph in a receipt row.
    const {version,today} = receipt;
    const [row] = sql.exec(snapshot+' AND version=?',projectId,version);
    return plan({...row,tasks:JSON.parse(row.tasks),targetFinish:row.targetFinish ?? undefined},today);
  }

  function forecast({expectedVersion,update}, today) {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) invalid('Supply the current version.');
    const current = latest(expectedVersion);
    // Before 0.52 the timestamp lived only in the event and retry receipt.
    if (current.version && !current.savedOn) {
      const [event] = sql.exec(`SELECT document FROM project_events WHERE project=?
        AND json_extract(document,'$.type')='project.renovation_saved'
        AND json_extract(document,'$.version')=? ORDER BY ordinal DESC LIMIT 1`,projectId,current.version);
      if (event) current.savedOn = JSON.parse(event.document).createdAt.slice(0,10);
    }
    return applySiteUpdate(current.tasks,update,today,current.savedOn ?? today,current.targetFinish);
  }
  function previewSiteUpdate(input) {
    const {impact} = forecast(input,now().slice(0,10));
    return {version:input.expectedVersion,preview:true,update:input.update,impact};
  }
  function recordSiteUpdate(input) {
    return operation('record_site_update',input,op => {
      const recordedAt = now(), today = recordedAt.slice(0,10);
      const {tasks,impact} = forecast(op,today);
      const actorId = typeof op.actor === 'string' ? op.actor : op.actor.id ?? op.actor.subject;
      if (typeof actorId !== 'string' || !actorId) invalid('A site report requires an identified editor.');
      const version = save(op,tasks,today,op.operationId,impact.targetFinish);
      return {version,preview:false,update:op.update,impact,actorId,recordedAt};
    });
  }
  return {getRenovation,saveRenovation,previewSiteUpdate,recordSiteUpdate};
}

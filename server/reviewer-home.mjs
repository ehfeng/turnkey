import {connectorPath} from '../shared/project-links.mjs';
import {isReviewerHomeId} from '../shared/reviewer.mjs';
import {seedMapleHouse} from './maple-house.mjs';

const actorId = 'turnkey:reviewer-seed';
const operations = ['survey-setup','add-nook','add-window'];

function requireSeed(condition) {
  if (!condition) throw Error('Unexpected reviewer project state.');
}

// Own exactly one synthetic coordinator. Neither the project nor a reviewer
// identity is ever inserted in the home, invitation or membership tables.
function allocate(sql,env) {
  sql.exec(`CREATE TABLE IF NOT EXISTS reviewer_home (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL, head TEXT)`);
  const [saved] = sql.exec('SELECT id,head FROM reviewer_home WHERE singleton=1');
  const id = saved ? saved.id : 'turnkey-reviewer-'+crypto.randomUUID();
  requireSeed(isReviewerHomeId(id) && id !== env.PROJECT_ID && id !== env.SOURCE_PROJECT_ID);
  const [taken] = sql.exec('SELECT 1 FROM homes WHERE id=? UNION ALL SELECT 1 FROM deleted_homes WHERE id=?',id,id);
  requireSeed(!taken);
  // No await before recording the allocation. Concurrent attempts on this
  // directory and cold starts after an interrupted seed always use this ID.
  if (!saved) sql.exec('INSERT INTO reviewer_home(singleton,id) VALUES (1,?)',id);
  return {id,ready:Boolean(saved?.head)};
}

function projectTools(coordinator,origin,projectId) {
  const url = new URL(connectorPath(projectId),origin);
  requireSeed(url.protocol === 'https:' && url.origin === origin);
  let sequence = 0;
  return async (name,args) => {
    requireSeed(args.projectId === projectId);
    const id = ++sequence;
    const request = new Request(url,{method:'POST',headers:{
      'Content-Type':'application/json', Accept:'application/json, text/event-stream', 'MCP-Protocol-Version':'2025-06-18',
    },body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}})});
    const canWrite = ['upload_project_image','initialize_project','apply_project_edits'].includes(name);
    const response = await coordinator.productionMcp(request,{actorId,canWrite});
    requireSeed(response.status === 200);
    const body = await response.json();
    const content = body.result?.structuredContent;
    requireSeed(body.id === id && body.result?.isError === false && content &&
      (content.projectId === undefined || content.projectId === projectId));
    return content;
  };
}

// Before replaying a partial seed, reject unrelated branches and history.
// The project store rechecks exact inputs and actor on every operation replay.
async function history(call, projectId) {
  const {branches} = await call('list_branches',{projectId});
  requireSeed(Array.isArray(branches));
  if (!branches.length) return [];
  requireSeed(branches.length === 1 && branches[0].name === 'main');
  const head = branches[0].headRevisionId;
  const {revisions} = await call('list_project_history',{projectId,head,limit:4});
  requireSeed(revisions[0]?.id === head && revisions.length <= operations.length);
  return revisions.reverse().map((revision,i)=>{
    requireSeed(revision.projectId === projectId && revision.actor?.id === actorId &&
      revision.operationId === operations[i] && revision.id);
    return revision.id;
  });
}

async function provision(env,project) {
  const projectId = project.id;
  const coordinator = env.PROJECTS.get(env.PROJECTS.idFromName(projectId));
  const registration = await coordinator.provisionProject(project);
  requireSeed(registration?.id === projectId);
  const call = projectTools(coordinator,env.IDENTITY_ORIGIN,projectId);
  await history(call,projectId);
  const {previous,head} = await seedMapleHouse(projectId,call);
  const revisions = await history(call,projectId);
  requireSeed(revisions.length === operations.length && revisions[1] === previous && revisions[2] === head);
  const areas = {'maple-study':12,'maple-nook':6};
  const targets = Object.keys(areas).map(id=>({type:'room',id,faces:['floor']}));
  const measured = await call('measure_geometry',{projectId,revisionId:head,unit:'m',targets});
  requireSeed(measured.revisionId === head && measured.areaUnit === 'm²' && measured.totalArea === 18 &&
    measured.items.length === targets.length && targets.every(({id}) =>
      measured.items.some(item => item.id === id && item.surfaces.some(face => face.face === 'floor' && face.area === areas[id]))));
  return head;
}

export async function ensureReviewerHome({sql,env}) {
  try {
    const {id,ready} = allocate(sql,env);
    const project = {id,slug:'review-maple-house',name:'Maple House',publicBranches:[]};
    if (!ready) {
      const head = await provision(env,project);
      sql.exec('UPDATE reviewer_home SET head=? WHERE singleton=1 AND id=?',head,id);
    }
    return project;
  } catch {
    // Never surface SQL, coordinator or project data on the login page.
    throw Error('Reviewer home unavailable.');
  }
}

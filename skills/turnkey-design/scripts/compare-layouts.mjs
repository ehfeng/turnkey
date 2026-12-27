// No SDK. Run from a signed-in shell with the Turnkey CLI on PATH.
import {spawnSync} from 'node:child_process';
import {mkdir, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';

function call(name, args) {
  const run = spawnSync('turnkey', ['api', name, '--input', '-'], {
    input:JSON.stringify(args), encoding:'utf8', maxBuffer:8*1024*1024,
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw Error(run.stderr || 'Turnkey request failed.');
  return JSON.parse(run.stdout);
}

function candidatesFor(room, item) {
  // Transform level coordinates back to the room frame before sampling.
  if (!room.polygonMm?.length) throw Error('Measure the room outline before sampling furniture positions.');
  const [ox,oy] = room.originMm ?? [0,0];
  const angle = -(room.yawDeg ?? 0)*Math.PI/180, c = Math.cos(angle), s = Math.sin(angle);
  const points = room.polygonMm.map(([x,y]) => [(x-ox)*c-(y-oy)*s,(x-ox)*s+(y-oy)*c]);
  function samples(axis) {
    const coords = points.map(p => p[axis]);
    const lo = Math.min(...coords), span = Math.max(...coords)-lo;
    return Array.from({length:5},(_,i) => Math.round(lo + span*(i+1)/6));
  }
  const candidates = [];
  for (const xMm of samples(0)) for (const yMm of samples(1)) {
    for (const yawDeg of [item.yawDeg,(item.yawDeg+90)%360]) {
      candidates.push({id:'layout-'+(candidates.length+1),edits:[
        {type:'move_furniture',id:item.id,pose:{xMm,yMm,yawDeg}},
      ]});
    }
  }
  return candidates;
}

function score(row, minimum) {
  const gap = row.results[0];
  if (row.status !== 'pass' || row.truncated || gap?.status !== 'measured' ||
      !Number.isFinite(gap.distanceMm) || gap.distanceMm < minimum) return null;
  return gap.distanceMm;
}

export async function compareLayouts({projectId,branch,roomId,move,anchor,minimum}, api = call) {
  const {branches} = await api('list_branches',{projectId});
  const revisionId = branches.find(b => b.name === branch)?.headRevisionId;
  if (!revisionId) throw Error('Unknown or empty branch.');
  const docs = await api('get_model_documentation',{projectId,revisionId});
  if (docs.editPath !== 'typed' || !docs.tools.some(t => t.name === 'evaluate_layouts'))
    throw Error('Select a native revision on a host supporting evaluate_layouts.');
  const {room,furniture,relatedDecisions} = await api('get_room_context',{projectId,revisionId,roomId});
  const item = furniture.find(row => row.id === move);
  if (!item || move === anchor || !furniture.some(row => row.id === anchor))
    throw Error('Choose two distinct furniture instances in this room.');
  const candidates = candidatesFor(room,item);
  const common = {projectId,branch,baseRevisionId:revisionId,roomId,
    queries:[{type:'clearance',instanceIds:[move,anchor]}]};
  const {candidates:rows} = await api('evaluate_layouts',{...common,candidates});
  const eligible = rows.map(row => ({id:row.id,gapMm:score(row,minimum)}))
    .filter(row => row.gapMm !== null).sort((a,b) => b.gapMm-a.gapMm);
  const picks = eligible.slice(0,3).map(row => candidates.find(c => c.id === row.id));
  const finalists = [];
  if (picks.length) {
    const result = await api('evaluate_layouts',{...common,candidates:picks,preview:true});
    for (const [i,pick] of picks.entries()) {
      const row = result.candidates[i];
      if (row.id !== pick.id || row.preview?.frameRevisionId !== revisionId ||
          row.preview.cameraPreset !== 'isometric' || row.preview.mimeType !== 'image/png' ||
          score(row,minimum) !== eligible[i].gapMm) throw Error('Finalist failed its preview check.');
      finalists.push({...pick,gapMm:eligible[i].gapMm,preview:row.preview});
    }
  }
  const diagnostics = {};
  for (const row of rows) {
    const reasons = [...row.issues, ...row.warnings].map(d => d.kind ?? d.code ?? 'other');
    if (row.truncated) reasons.push('truncated');
    if (row.results[0]?.status === 'unknown') reasons.push(row.results[0].reason ?? 'unknown_gap');
    if (row.results[0]?.distanceMm < minimum) reasons.push('below_requested_gap');
    for (const reason of new Set(reasons)) diagnostics[reason] = (diagnostics[reason] ?? 0)+1;
  }
  return {...common,minimumMm:minimum,evaluated:rows.length,eligible:eligible.length,diagnostics,
    statuses:rows.reduce((counts,row) => {
      counts[row.status]=(counts[row.status] ?? 0)+1;
      return counts;
    },{}),relatedDecisions,finalists};
}

export async function writeComparison(report, out) {
  await mkdir(out,{mode:0o700});
  const cards = [];
  const finalists = [];
  for (const [index,{preview,...pick}] of report.finalists.entries()) {
    const file = 'option-'+(index+1)+'.png';
    await writeFile(join(out,file),Buffer.from(preview.data,'base64'));
    finalists.push({...pick,file});
    cards.push(`<figure><img src="${file}" alt="Isometric room schematic for option ${index+1}">
      <figcaption>Option ${index+1} <strong>${Math.floor(pick.gapMm)} mm</strong></figcaption></figure>`);
  }
  // The page uses only local images and numeric metrics. Exact edits and
  // revision IDs stay in JSON for subsequent checks or explicit selection.
  const summary = {...report,finalists};
  await writeFile(join(out,'results.json'),JSON.stringify(summary,null,2)+'\n');
  await writeFile(join(out,'index.html'),`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Layout comparison</title>
<style>
body{margin:6vw;background:#faf9f5;color:#173c36;font:16px/1.55 system-ui}
h1{font:normal clamp(2rem,5vw,4rem) Georgia;margin:.25em 0}
main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,270px),1fr));gap:2vw;margin:3em 0}
figure{margin:0}img{width:100%;display:block}figcaption{display:flex;justify-content:space-between;border-top:1px solid #95ada5;padding:1em 0}
strong{font-variant-numeric:tabular-nums}small{letter-spacing:.12em;text-transform:uppercase}
</style>
<small>Turnkey · Unsaved study</small><h1>Layout comparison</h1>
<p>${report.eligible} of ${report.evaluated} layouts passed all checks with a gap of at least ${report.minimumMm} mm.</p>
<main>${cards.join('') || 'No option qualified. See the diagnostics in results.json for failed or incomplete checks.'}</main>
<p>Ranked by the gap between the selected pieces. Check walking paths and door swings separately.</p></html>`);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const names = ['project-id','branch','room-id','move','anchor','min-mm','out'];
    const {values} = parseArgs({options:Object.fromEntries(names.map(name => [name,{type:'string'}]))});
    const minimum = Number(values['min-mm']);
    if (names.some(name => !values[name]?.trim()) || !Number.isFinite(minimum) || minimum < 0)
      throw Error('Supply --project-id ID --branch NAME --room-id ROOM --move ID --anchor ID --min-mm GAP --out NEW_DIR');
    const report = await compareLayouts({projectId:values['project-id'],branch:values.branch,
      roomId:values['room-id'],move:values.move,anchor:values.anchor,minimum});
    const {evaluated,eligible,finalists,diagnostics} = await writeComparison(report,values.out);
    console.log(JSON.stringify({evaluated,eligible,finalists,diagnostics,path:resolve(values.out,'index.html')},null,2));
  } catch (error) {
    console.error(error.message);
    process.exitCode=1;
  }
}

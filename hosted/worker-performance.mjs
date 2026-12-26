import {mcpVersion} from '../server/mcp-catalog.mjs';
import {readJsonRequest} from '../server/project-api.mjs';
import {privateHeaders} from './worker-storage.mjs';

const reply = status => new Response(null, {status, headers:privateHeaders});
const bounded = (n, max) => Number.isInteger(n) && n >= 0 && n <= max;
const milestones = ['sceneMs','firstViewMs','geometryMs','toolsMs'];

// Browser input is untrusted even after sign-in. Only emit known enums and
// bounded counts. No free text, request identifiers or project lookup.
function summary(input) {
  if (input?.version !== mcpVersion) return;
  if (input.kind === 'motion') {
    const {frames, slowFrames, maxGapMs} = input;
    if (Object.keys(input).length !== 5 || !bounded(frames,120) || !frames ||
        !bounded(slowFrames,frames) || !bounded(maxGapMs,600000) ||
        (maxGapMs > 50) !== (slowFrames > 0)) return;
    return {event:'viewer_motion', version:mcpVersion, frames, slowFrames, maxGapMs};
  }
  const {view, outcome, elapsedMs} = input;
  if (input.kind !== 'load' || !['3d','sheet'].includes(view) ||
      !['complete','incomplete','fallback','failed','aborted'].includes(outcome) ||
      !bounded(elapsedMs,600000)) return;
  const entry = {event:'viewer_load', version:mcpVersion, view, outcome, elapsedMs};
  let previous = 0;
  for (const key of milestones) {
    if (!Object.hasOwn(input,key)) continue;
    if (!bounded(input[key],elapsedMs) || input[key] < previous) return;
    previous = entry[key] = input[key];
  }
  if (Object.keys(entry).length !== Object.keys(input).length) return;
  if (outcome === 'complete' && (entry.sceneMs == null || entry.firstViewMs == null ||
      entry.toolsMs == null || (view === '3d' && entry.geometryMs == null))) return;
  if (view === 'sheet' && entry.geometryMs != null) return;
  return entry;
}

export async function recordViewerPerformance(request, url, user) {
  if (request.method !== 'POST') return new Response(null,{status:405,headers:{...privateHeaders,Allow:'POST'}});
  if (url.search || request.headers.get('Origin') !== url.origin || !(await user())?.subject) return reply(403);
  let input;
  try { input = await readJsonRequest(request,512); }
  catch (error) { return reply(error.status || 400); }
  const entry = summary(input);
  if (!entry) return reply(400);
  console.info(entry);
  return reply(204);
}

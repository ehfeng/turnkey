import {canEditProject} from '../shared/project-members.mjs';
import {missing, privateHeaders} from './worker-storage.mjs';

export async function routeCalendar(request, {coordinator, directory, member}, action) {
  if (!directory) return missing();
  const url = new URL(request.url);
  if (action === 'schedule.ics' && ['GET','HEAD'].includes(request.method)) {
    const token = url.searchParams.get('key');
    if (!token || !/^[0-9a-f]{64}$/.test(token)) return missing();
    const result = await coordinator.productionCalendar('feed',token);
    if (!result.calendar) return missing();
    return new Response(request.method === 'HEAD' ? null : result.calendar, {headers:{
      ...privateHeaders, 'Content-Type':'text/calendar; charset=utf-8', 'Referrer-Policy':'no-referrer',
      'X-Content-Type-Options':'nosniff', 'Content-Disposition':'attachment; filename="renovation.ics"',
    }});
  }
  if (!['status','create','revoke'].includes(action)) return missing();
  if (action === 'status' ? request.method !== 'GET' :
      request.method !== 'POST' || request.headers.get('Origin') !== url.origin ||
      request.headers.get('Content-Type') !== 'application/json') return missing();
  const user = await member();
  if (!canEditProject(user?.role)) return missing();
  const {status, active, token} = await coordinator.productionCalendar(action,user.subject);
  return Response.json({active, token}, {status, headers:privateHeaders});
}

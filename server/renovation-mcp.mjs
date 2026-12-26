import {mcpVersion} from './mcp-catalog.mjs';

// The account Worker and a project connector each serve their own version.
// A host may preload this template before a home or a tool result is known.
// https://developers.openai.com/plugins/reference#tool-descriptor-parameters
const uri = 'ui://turnkey/renovation-impact-' + mcpVersion + '.html';
const mimeType = 'text/html;profile=mcp-app';
const ui = {prefersBorder:true, csp:{connectDomains:[],resourceDomains:[]}};
const description = 'Compare the previous and revised renovation finish, inspect task dependencies and drill into crew estimates.';
export const impactResource = {uri, name:'Renovation forecast', description, mimeType, _meta:{ui}};

export async function impactContents() {
  const {renovationImpactHtml} = await import('../shared/renovation-impact.mjs');
  return {uri, mimeType, text:renovationImpactHtml(), _meta:{ui, 'openai/widgetDescription':description}};
}

export const isSiteUpdate = name => name === 'preview_site_update' || name === 'record_site_update';

export function withImpactTemplate(tool) {
  if (!isSiteUpdate(tool.name) && tool.name !== 'show_finish_ranges') return tool;
  // The card is read-only. Only the agent can invoke these tools.
  return {...tool, _meta:{
    ...tool._meta, ui:{resourceUri:uri,visibility:['model']}, 'openai/outputTemplate':uri,
  }};
}

// Keep clients without MCP Apps useful. The complete list of changes and
// evidence is available in structuredContent even on very large plans.
export function impactText({preview, version, impact}) {
  const {summary, changes} = impact;
  const lines = [(preview ? 'Preview only' : 'Recorded') + ' · Plan v' + version, summary];
  // Always show the reported task and the activity setting the final date,
  // even if a long parallel sequence sorts ahead of them.
  const selected = new Set([changes.find(c => c.id === impact.update.taskId),
    changes.find(c => c.afterFinish === impact.afterFinish)]);
  for (const change of changes) {
    if (selected.size >= 10) break;
    selected.add(change);
  }
  for (const change of changes.filter(c => selected.has(c))) {
    const {title,beforeFinish,afterFinish,beforeRange,afterRange,reason} = change;
    const finish = (day,range) => range ? day+' (P10–P90 '+range.p10+' to '+range.p90+')' : day;
    const from = finish(beforeFinish,beforeRange), to = finish(afterFinish,afterRange);
    const dates = from === to ? to : from+' → '+to;
    lines.push('• ' + title + ' (' + dates + ') — ' + reason);
  }
  if (changes.length > selected.size) lines.push('Plus ' + (changes.length - selected.size) + ' more tasks in the forecast.');
  return lines.join('\n');
}

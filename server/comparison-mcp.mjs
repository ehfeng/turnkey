import {mcpVersion} from './mcp-catalog.mjs';
import {comparisonLink} from '../shared/saved-view.mjs';
import {isReviewerHomeId} from '../shared/reviewer.mjs';

const uri='ui://turnkey/design-comparison-'+mcpVersion+'.html';
const mimeType='text/html;profile=mcp-app';
const ui={prefersBorder:true,csp:{connectDomains:[],resourceDomains:[]}};
const description='Switch between two saved room schematics from the same viewpoint and open the exact comparison in Turnkey.';
export const comparisonResource={uri,name:'Saved design comparison',mimeType,description,_meta:{ui}};

// The shared template contains no home data. Only an authorized tool result
// supplies the two images, and the viewer checks access again on every open.
export async function comparisonContents(origin) {
  const {designComparisonHtml}=await import('../shared/design-comparison.mjs');
  // Claude validates ui.domain as a sandbox origin. Use the ChatGPT-specific
  // alias for Turnkey's external app origin, leaving sandbox selection to each host.
  // https://claude.com/docs/connectors/building/mcp-apps/troubleshooting#uidomain-validation-fails
  // https://developers.openai.com/plugins/build/chatgpt-ui
  return {uri,mimeType,text:designComparisonHtml(),_meta:{ui,'openai/widgetDomain':origin,'openai/widgetDescription':description,
    'openai/widgetCSP':{connect_domains:[],resource_domains:[],redirect_domains:[origin]}}};
}

export function withComparisonTemplate(tool) {
  if (tool.name!=='compare_revisions' || !tool.outputSchema?.properties?.comparison) return tool;
  return {...tool,_meta:{...tool._meta,ui:{resourceUri:uri,visibility:['model']},'openai/outputTemplate':uri}};
}

const label=revision=>String(revision.intent || revision.message || revision.id.slice(0,12)).slice(0,100);

export async function presentComparison(diff,a,b,{projectId,roomId},request) {
  const url=comparisonLink(request.url,projectId,a.id,b.id);
  const {groups}=diff;
  const summary=groups.length ? groups.slice(0,3).map(group=>group.summary.slice(0,120)).join(' · ')+
    (groups.length>3?' · +'+(groups.length-3)+' more':'') : 'No recorded design changes.';
  const comparison={labelA:label(a),labelB:label(b),summary};
  // Disposable reviewer fixtures are only accessible through MCP.
  const result={...(!isReviewerHomeId(projectId) && {viewerUrl:url.href}),comparison,...diff};
  if (a.id===b.id) return result;
  const rooms=revision=>revision.completeness==='source-only'?[]:revision.state.model?.rooms ?? [];
  const left=rooms(a),right=rooms(b);
  // An inferred preview should never choose an arbitrary, unrelated room.
  const changed=new Set(groups.flatMap(row=>row.roomIds));
  const id=roomId ?? (changed.size===1 ? [...changed][0] : undefined);
  const first=left.find(room=>room.id===id),last=right.find(room=>room.id===id);
  if (!first || !last || first.levelId!==last.levelId) return result;
  comparison.roomId=id;
  comparison.roomName=last.name || first.name || id;
  url.searchParams.set('room',id);
  if (result.viewerUrl) result.viewerUrl=url.href;
  if (first.polygonMm?.length && last.polygonMm?.length && !new URL(request.url).pathname.startsWith('/api/v1/')) {
    try {
      const {renderRoomComparison}=await import('./room-preview.mjs');
      const images=renderRoomComparison(a,b,id);
      // Identical schematics cannot show finishes or source-built details.
      if (images[0]!==images[1]) result.comparisonImages=images;
    } catch {
      // A historical model may support a diff but lack drawable geometry.
      comparison.summary+=' Room preview unavailable.';
    }
  }
  return result;
}

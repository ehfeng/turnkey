import {mcpVersion} from './mcp-catalog.mjs';
import {comparisonLink} from '../shared/saved-view.mjs';
import {isReviewerHomeId} from '../shared/reviewer.mjs';

const uri='ui://turnkey/design-comparison-'+mcpVersion+'.html';
const mimeType='text/html;profile=mcp-app';
const description='Switch between matched previews of two saved designs. Select the image to view the comparison in 3D when available.';
// Keep the first view inline even on hosts that prefer fullscreen.
// https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#display-modes
const display={availableDisplayModes:['inline','fullscreen'],preferredDisplayMode:'inline'};
export const comparisonUri=uri;
export function comparisonResource(origin) {
  const ui={...display,prefersBorder:true,csp:{connectDomains:[],resourceDomains:[origin]}};
  return {uri,name:'Saved design comparison',mimeType,description,_meta:{ui}};
}

// The shared template contains no home data. Only an authorized tool result
// supplies the geometry. The public renderer receives no project identifiers.
export async function comparisonContents(origin) {
  const {designComparisonHtml}=await import('../shared/design-comparison.mjs');
  const {_meta:{ui}}=comparisonResource(origin);
  const script=new URL('/app/render-page.js',origin);
  script.searchParams.set('v',mcpVersion);
  // Claude validates ui.domain as a sandbox origin. Use the ChatGPT-specific
  // alias for Turnkey's external app origin, leaving sandbox selection to each host.
  // https://claude.com/docs/connectors/building/mcp-apps/troubleshooting#uidomain-validation-fails
  // https://developers.openai.com/plugins/build/chatgpt-ui
  return {uri,mimeType,text:designComparisonHtml(script.href),_meta:{ui,'openai/ui':display,'openai/widgetDomain':origin,'openai/widgetDescription':description,
    'openai/widgetCSP':{connect_domains:[],resource_domains:[origin],redirect_domains:[origin]}}};
}

export function withComparisonTemplate(tool) {
  if (tool.name!=='compare_revisions' || !tool.outputSchema?.properties?.comparison) return tool;
  return {...tool,_meta:{...tool._meta,ui:{resourceUri:uri,visibility:['model']},'openai/outputTemplate':uri}};
}

const label=revision=>String(revision.intent || revision.message || revision.id.slice(0,12)).slice(0,100);

// Only the MCP transport requests the preview. Plain JSON endpoints never
// build or serialize geometry, even if they call the same project service.
export const comparisonPreview=Symbol('comparisonPreview');

export function presentComparison(diff,a,b,{projectId,roomId},request) {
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
  if (id) {
    if (!first || !last || first.levelId!==last.levelId) return result;
    comparison.roomId=id;
    comparison.roomName=last.name || first.name || id;
    url.searchParams.set('room',id);
    if (result.viewerUrl) result.viewerUrl=url.href;
  }
  result[comparisonPreview]=budget=>previewMetadata(a,b,id,budget);
  return result;
}

async function previewMetadata(a,b,roomId,budget) {
  if (budget<=0) return;
  const meta={};
  try {
    const {comparisonScene}=await import('./comparison-scene.mjs');
    const pair=comparisonScene(a,b,roomId);
    if (pair) {
      const size=JSON.stringify(pair).length;
      if (size<=budget) {
        meta.comparisonScene=pair;
        budget-=size;
      }
    }
  } catch { /* Keep the diff and try the schematic for older models. */ }
  if (roomId && budget>0) {
    try {
      const {renderRoomComparison}=await import('./room-preview.mjs');
      const images=renderRoomComparison(a,b,roomId);
      // Identical schematics cannot show finishes or source-built details.
      if (images[0]!==images[1] && images[0].length+images[1].length<=budget) meta.comparisonImages=images;
    } catch { /* Missing schematics don't invalidate a working 3D comparison. */ }
  }
  if (Object.keys(meta).length) return meta;
}

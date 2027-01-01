import {mcpVersion} from './mcp-catalog.mjs';

const uri='ui://turnkey/room-edit-'+mcpVersion+'.html';
const mimeType='text/html;profile=mcp-app';
const description='Show the checked room layout, measured gaps and save outcome as soon as the edit returns.';
const display={availableDisplayModes:['inline'],preferredDisplayMode:'inline'};
const ui={...display,prefersBorder:true,csp:{connectDomains:[],resourceDomains:[]}};
export const roomEditResource={uri,name:'Room edit',mimeType,description,_meta:{ui}};

// The same template can be preloaded for every room. Only the authenticated
// tool result supplies a plan. The card needs no HTTP or tool access.
export async function roomEditContents() {
  const {roomEditCardHtml}=await import('../shared/room-edit-card.mjs');
  return {uri,mimeType,text:roomEditCardHtml(),_meta:{ui,'openai/ui':display,
    'openai/widgetDescription':description,'openai/widgetCSP':{connect_domains:[],resource_domains:[]}}};
}

export function withRoomEditTemplate(tool) {
  // During rolling upgrades some coordinators can still return older results.
  if (!['evaluate_room_edit','apply_room_edit'].includes(tool.name) || !tool.outputSchema?.properties?.displayMode)
    return tool;
  return {...tool,_meta:{...tool._meta,ui:{resourceUri:uri,visibility:['model']},'openai/outputTemplate':uri}};
}

import pkg from '../package.json' with {type:'json'};
import schema from '../schemas/project-v1.json' with {type:'json'};

const json = (schema,example) => ({'application/json':{schema,...(example && {example})}});
const errors = {
  400:'Invalid JSON or arguments. Check error.details and the operation schema.',
  401:'Missing or expired bearer token.',
  403:'The token or project role does not permit this action.',
  404:'The project, operation or requested record is unavailable.',
  405:'Use the documented method for this endpoint.',
  409:'State conflict. Read the current branch head and check the candidate again before saving.',
  413:'Reduce the request body or the size of the requested layout report.',
  415:'Send application/json.',
  default:'The request failed. Inspect error.code and error.message.',
};
const errorResponses = Object.fromEntries(Object.keys(errors).map(status => [
  status,{$ref:'#/components/responses/Error'+status},
]));

// Synthetic IDs illustrate how results feed the next request. Respect a
// project-scoped descriptor and never suggest an edit the host omits.
function requestExample(name,properties = {}) {
  const projectId = properties.projectId?.const ?? 'example-home';
  const revisionId = 'observed-head';
  const queries = [{type:'clearance',instanceIds:['chair','desk']}];
  const move = xMm => ({type:'move_furniture',id:'chair',pose:{xMm}});
  switch (name) {
    case 'list_homes': return {};
    case 'list_branches': return {projectId,includeAccess:true};
    case 'get_model_documentation':
    case 'get_project_revision': return {projectId,revisionId};
    case 'find_model_objects': return {projectId,revisionId,type:'furniture'};
    case 'get_room_context':
    case 'render_room': return {projectId,revisionId,roomId:'study'};
    case 'query_geometry': return {projectId,revisionId,queries};
    case 'measure_geometry': return {projectId,revisionId,targets:[{type:'room',id:'study'}]};
    case 'evaluate_layouts': return {
      projectId,branch:'main',baseRevisionId:revisionId,roomId:'study',queries,
      candidates:[{id:'west',edits:[move(1400)]},{id:'east',edits:[move(1800)]}],
    };
    case 'apply_project_edits':
    case 'evaluate_project_edits': {
      if (!properties.edits?.items?.oneOf?.some(op=>op.properties?.type?.const==='move_furniture')) break;
      return {
        projectId,branch:'main',baseRevisionId:revisionId,
        edits:[move(1400)],
        ...(name==='apply_project_edits' ? {
          operationId:'move-chair-1',
          ...(properties.expectedHeadRevisionId && {expectedHeadRevisionId:revisionId}),
        } : {queries}),
      };
    }
  }
}

export function publicOpenApi(tools,origin) {
  const paths = {
    '/api/v1/openapi.json':{get:{
      operationId:'get_openapi',summary:'Discover available operations',
      parameters:[{name:'projectId',in:'query',required:false,schema:{type:'string',minLength:1},
        description:'Limit discovery to one accessible home. Account discovery can combine edit types across homes.'}],
      responses:{200:{description:'OpenAPI document for the authenticated caller.',content:json({type:'object'})},...errorResponses},
    }},
  };
  for (const tool of tools) {
    const {name,description,inputSchema,outputSchema,annotations} = tool;
    const example = requestExample(name,inputSchema.properties);
    const compatible = example && Object.keys(example).every(key=>Object.hasOwn(inputSchema.properties ?? {},key)) &&
      (inputSchema.required ?? []).every(key=>Object.hasOwn(example,key));
    paths['/api/v1/'+name] = {post:{
      operationId:name,description,
      ...(annotations && {'x-turnkey-read-only':annotations.readOnlyHint === true}),
      requestBody:{required:true,content:json(inputSchema,compatible && example)},
      responses:{
        200:{description:'Operation result.',content:json(outputSchema ?? {type:'object'})},
        ...errorResponses,
      },
    }};
  }
  return {
    openapi:'3.1.0',
    info:{title:'Turnkey project API',version:pkg.version,
      description:'Send a JSON object to each POST operation. On shared hosts, select a projectId with list_homes and refresh discovery for that home. Use list_branches to find a headRevisionId. Pass it as revisionId to get_model_documentation to check editPath and capabilities. Only typed revisions support native edits. Replace the example IDs with your own. Retry a write with its original operationId and identical arguments.'},
    servers:[{url:origin}],
    security:[{bearerAuth:[]}],
    paths,
    components:{
      securitySchemes:{bearerAuth:{type:'http',scheme:'bearer',description:'Use a token for the same Turnkey resource as /mcp on this origin.'}},
      schemas:{Error:{type:'object',required:['error'],properties:{error:{...schema.$defs.Error,required:['code','message']}}}},
      responses:Object.fromEntries(Object.entries(errors).map(([status,description])=>[
        'Error'+status,{description,content:json({$ref:'#/components/schemas/Error'})},
      ])),
    },
  };
}

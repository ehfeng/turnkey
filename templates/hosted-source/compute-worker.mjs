// Only the named Durable Object binding provides access to the compute service.
export {SourceCompute} from 'turnkey/source-container';
export default {fetch(){return new Response(null,{status:404});}};

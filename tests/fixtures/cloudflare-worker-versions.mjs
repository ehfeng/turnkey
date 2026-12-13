// Synthetic results derived from the documented GET response schemas. The
// legacy fixture includes binding and runtime evidence for retention. The
// modern fixture leaves the optional routing options at their documented defaults.

// https://developers.cloudflare.com/api/workers/legacy/scripts/versions/methods/get/
export const scriptVersion = {
  id:'b580ec3e-1ba5-4a14-b129-1c87a9c10011',
  number:4,
  resources:{
    script_runtime:{compatibility_date:'2026-11-13'},
    bindings:[
      {name:'ASSETS',type:'assets'},
      {name:'LAYOUTS',type:'durable_object_namespace',namespace_id:'e'.repeat(32)},
    ],
  },
};

// GET /client/v4/accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}
// https://developers.cloudflare.com/api/workers/legacy/scripts/versions/methods/get/
// resources.bindings is optional. The browser variant requires only name and type.
export const browserBinding={name:'BROWSER',type:'browser'};

// https://developers.cloudflare.com/api/workers/versions/methods/get/
export const workerVersion = {
  id:'b580ec3e-1ba5-4a14-b129-1c87a9c10011',
  number:4,
  created_on:'2026-11-13T12:00:00Z',
  urls:[],
  assets:{},
};

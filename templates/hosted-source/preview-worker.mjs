import {serveCloudflareSourcePreview} from 'turnkey/source-cloudflare';
export default {fetch(request,env) {
  return serveCloudflareSourcePreview(request,{bucket:env.SOURCE_OUTPUTS,
    allowedOrigin:env.SOURCE_PREVIEW_ORIGIN,previewSecret:env.SOURCE_PREVIEW_SECRET});
}};

import {serveCloudflareSourcePreview} from 'turnkey/source-cloudflare';
import {previewTypography} from './dist/preview-typography.mjs';
export default {fetch(request,env) {
  return serveCloudflareSourcePreview(request,{bucket:env.SOURCE_OUTPUTS,previewTypography,
    allowedOrigin:env.SOURCE_PREVIEW_ORIGIN,previewSecret:env.SOURCE_PREVIEW_SECRET,editorOrigin:env.IDENTITY_ORIGIN});
}};

const types = {
  css:'text/css; charset=utf-8',
  html:'text/html; charset=utf-8',
  js:'application/javascript; charset=utf-8',
};

const decode=Uint8Array.fromBase64 ?? (value=>Uint8Array.from(atob(value),char=>char.charCodeAt(0)));

export function createAppAssets(assets) {
  return {
    fetch(request) {
      const {pathname}=new URL(request.url);
      const asset=assets[pathname];
      if (!asset) return new Response(null,{status:404});
      if (request.method!=='GET' && request.method!=='HEAD') {
        return new Response(null,{status:405,headers:{Allow:'GET, HEAD'}});
      }
      const etag='"'+asset.etag+'"';
      const headers={'Cache-Control':'public, max-age=0, must-revalidate',ETag:etag};
      const validators=request.headers.get('If-None-Match')?.split(',')??[];
      if (validators.some(value=>value.trim()==='*' || value.trim().replace(/^W\//,'')===etag)) {
        return new Response(null,{status:304,headers});
      }
      headers['Content-Type']=types[pathname.split('.').at(-1)]??'application/octet-stream';
      headers['Content-Length']=String(asset.size);
      return new Response(request.method==='HEAD'?null:decode(asset.body),{headers});
    },
  };
}

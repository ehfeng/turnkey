const types = {
  css:'text/css',
  html:'text/html; charset=utf-8',
  ico:'image/x-icon',
  jpg:'image/jpeg',
  json:'application/json',
  png:'image/png',
  js:'text/javascript',
  svg:'image/svg+xml',
  woff2:'font/woff2',
};

const decode=Uint8Array.fromBase64 ?? (value=>Uint8Array.from(atob(value),char=>char.charCodeAt(0)));

export function createAppAssets(assets) {
  // Entry filenames stay fixed for old pages. New pages request the exact
  // build, just like the content-hashed chunks imported by the entry point.
  const versioned = path => assets[path] && path+'?v='+assets[path].etag;
  return {
    viewerFiles:{scriptUrl:versioned('/app/house-review.js'),styleUrl:versioned('/app/house.css'),
      privateViewUrl:versioned('/app/private-view.js')},
    fetch(request) {
      const {pathname,searchParams}=new URL(request.url);
      const asset=assets[pathname];
      if (!asset) return new Response(null,{status:404});
      if (request.method!=='GET' && request.method!=='HEAD') {
        return new Response(null,{status:405,headers:{Allow:'GET, HEAD'}});
      }
      const etag='"'+asset.etag+'"';
      const versioned = searchParams.get('v')===asset.etag || /^\/app\/chunks\/[^/]+-[\w-]{8}\.js$/.test(pathname);
      const headers={'Cache-Control':versioned ? 'public, max-age=7776000, immutable' : 'public, max-age=0, must-revalidate',ETag:etag};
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

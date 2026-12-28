// An authenticated editor can redirect a no-referrer frame or a standalone
// document here. Both need a signed URL. The sandbox reads relative assets
// with an opaque origin, while only a standalone viewer revalidates geometry.
export function previewRequest(request,origin,editorOrigins,name,geometry) {
  const {headers}=request;
  const from=headers.get('Origin'),referer=headers.get('Referer');
  const site=headers.get('Sec-Fetch-Site'),mode=headers.get('Sec-Fetch-Mode'),dest=headers.get('Sec-Fetch-Dest');
  if(![null,'same-origin','none','same-site','cross-site'].includes(site)) return false;
  const navigation=name==='index.html' && request.method==='GET' && mode==='navigate' &&
    (dest==='iframe' || dest==='document');
  const trusted=value=>value===origin || (navigation && editorOrigins.has(value));
  if(from!==null && from!=='null' && !trusted(from)) return false;
  if(referer!==null) {
    try {if(!trusted(new URL(referer).origin)) return false;}
    catch {return false;}
  }
  if(navigation) return true;
  if(from==='null') return !geometry && name!=='index.html' && (site===null || site==='cross-site') &&
    (mode===null || mode==='cors');
  if(site===null || site==='same-origin' || site==='none') return true;
  // Classic scripts and stylesheets in the opaque frame omit Origin.
  return site==='cross-site' && from===null && mode==='no-cors' &&
    ((name==='viewer.js' && dest==='script') || (name==='viewer.css' && dest==='style'));
}

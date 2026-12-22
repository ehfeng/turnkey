import {fileURLToPath} from 'node:url';
import {lightingBytes} from '../preview/still-lighting.mjs';

export {lightingPath,stillOrigin} from '../preview/still-lighting.mjs';

// Generate one fixed, public texture inside an isolated page. A viewer may
// request the result but can never contribute bytes or choose bake inputs.
async function bake(browser) {
  // A speculative bake owns its browser. A normal capture can lend its
  // existing sandbox. Both use the same isolated, network-disabled page.
  if(typeof browser==='function') {
    const owned=await browser();
    const timer=setTimeout(()=>{void owned.close().catch(()=>{});},20000);
    try {return await bake(owned);}
    finally {clearTimeout(timer);await owned.close();}
  }
  const {build} = await import('vite');
  const entry = fileURLToPath(new URL('./still-lighting-browser.mjs',import.meta.url));
  const result = await build({configFile:false,envFile:false,publicDir:false,logLevel:'silent',
    root:fileURLToPath(new URL('../',import.meta.url)),
    build:{write:false,lib:{entry,name:'StillLighting',formats:['iife']}}});
  const script = [result].flat()[0].output.find(file => file.type === 'chunk').code;
  const page = await browser.newPage({serviceWorkers:'block',acceptDownloads:false});
  try {
    await page.route('**/*', route=>route.abort());
    await page.addScriptTag({content:script});
    const encoded = await page.evaluate(()=>StillLighting.bake());
    if (encoded) return Buffer.from(encoded,'base64');
  } finally {
    await page.close();
  }
}

// One shared promise limits concurrent work. An interrupted first capture
// falls back to ordinary rendering for waiters and permits the next retry.
export function lightingCache(generate = bake) {
  let cached;
  return browser => {
    if (!cached) {
      cached = Promise.resolve().then(()=>generate(browser)).then(bytes=>{
        if (bytes?.length !== lightingBytes) throw Error('Invalid reflection texture.');
        return bytes;
      }).catch(()=>{cached = undefined;});
    }
    return cached;
  };
}
export const stillLighting = lightingCache();

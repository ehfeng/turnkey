// Build from a trusted checkout. Only the locked production install from the
// temporary directory can enter this archive, never the developer's node_modules.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream,createWriteStream,copyFileSync,existsSync,lutimesSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {createGzip} from 'node:zlib';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

const [source,destination,target='linux-x64',...extra]=process.argv.slice(2);
if (!source || !destination || extra.length || !['linux-x64','linux-arm64','host','source-only'].includes(target)) {
  throw Error('Usage: node pack-runtime.mjs TURNKEY_CHECKOUT ARCHIVE.tgz [linux-x64|linux-arm64|host|source-only]');
}
const cwd=mkdtempSync(join(tmpdir(),'turnkey-runtime-'));
try {
  const files=['package.json','package-lock.json','server','preview','shared','lib','schemas','index.html','design.html'];
  if (target!=='source-only') {
    for (const file of ['package.json','package-lock.json']) copyFileSync(resolve(source,file),join(cwd,file));
    const native=target==='host';
    const arch=native ? process.arch : target.split('-')[1];
    const platform=native ? [] : ['--os=linux','--cpu='+arch,'--libc=glibc'];
    execFileSync('npm',['ci','--ignore-scripts','--no-audit','--no-fund','--omit=dev','--include=optional',...platform],
      {cwd,stdio:['ignore','ignore','inherit']});
    // npm tolerates missing optional packages. Vite needs its platform binaries.
    if (!native) {
      for (const prefix of ['@rolldown/binding-','lightningcss-']) {
        const name=prefix+target+'-gnu';
        if (!existsSync(join(cwd,'node_modules',name,'package.json'))) throw Error('Missing runtime dependency '+name);
      }
    }
    const system=native ? process.platform : 'linux';
    writeFileSync(join(cwd,'.runtime-platform'),system+'-'+arch+'\n');
    // Fresh npm extraction timestamps would otherwise invalidate an identical
    // release. Only modify the disposable install, never the checkout.
    for (const name of readdirSync(cwd,{recursive:true})) lutimesSync(join(cwd,name),0,0);
    files.push('-C',cwd,'node_modules','.runtime-platform');
  }
  // Use Node's zero-timestamp gzip header on both macOS and Linux.
  const tar=join(cwd,'runtime.tar');
  // Type declarations and source maps are unnecessary for executing the compiler.
  const omit=['*.d.ts','*.d.mts','*.d.cts','*.map'].map(pattern=>'--exclude=node_modules/'+pattern);
  // Both builder VMs expose Three's distribution and its addons. Neither
  // exposes the separate, unbundled source tree (hundreds of small files).
  omit.push('--exclude=node_modules/three/src');
  execFileSync('tar',['--format','ustar',...omit,'-cf',tar,'-C',resolve(source),...files],
    {env:{...process.env,COPYFILE_DISABLE:'1'}});
  await pipeline(createReadStream(tar),createGzip(),createWriteStream(resolve(destination)));
  console.log(createHash('sha256').update(readFileSync(destination)).digest('hex'));
} finally {
  rmSync(cwd,{recursive:true,force:true});
}

// Run against a trusted Turnkey checkout with its release lockfile.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
const [source,destination]=process.argv.slice(2);
if(!source||!destination) throw new Error('Usage: node pack-runtime.mjs TURNKEY_CHECKOUT ARCHIVE.tgz');
execFileSync('tar',['--format','ustar','-czf',resolve(destination),'-C',resolve(source),'package.json','package-lock.json','server','preview','shared','lib','schemas','index.html','design.html'],{env:{...process.env,COPYFILE_DISABLE:'1'}});
console.log(createHash('sha256').update(readFileSync(destination)).digest('hex'));

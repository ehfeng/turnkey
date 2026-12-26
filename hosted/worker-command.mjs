import {realpathSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

// Older supported Node versions lack import.meta.main. For a CLI reached
// through a symlink, Node may resolve the module URL but leave argv as typed.
export function isWorkerCommand(meta) {
  if (typeof meta.main==='boolean') return meta.main;
  if (!process.argv[1]) return false;
  try { return pathToFileURL(realpathSync(process.argv[1])).href===meta.url; }
  catch { return false; } // Also importable from stdin and eval.
}

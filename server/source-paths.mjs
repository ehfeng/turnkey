import { projectError } from '../shared/project.mjs';

export const sourceOid = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
export function sourcePath(value, allowRoot = false) {
  if (allowRoot && value === '') return '';
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\\:\u0000-\u001f\u007f]/.test(value) ||
      value.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw projectError(400, 'invalid_source_path', 'Use a relative project file path.', {path:value});
  }
  return value;
}

export function readSourceText(bytes) {
  if (bytes.includes(0)) return null;
  try { return new TextDecoder('utf-8', {fatal:true}).decode(bytes); }
  catch { return null; }
}

export async function applyFileEdits(files, edits, {readBlob, writeBlob, attachment}) {
  // Work on an unpublished tree. A failure anywhere leaves every draft version intact.
  if (!Array.isArray(edits) || !edits.length || edits.length > 100) throw projectError(400,'invalid_source_edit','Supply 1–100 file edits.');
  const output = new Map(files);
  for (const [index, edit] of edits.entries()) {
    const error = message => { throw projectError(400, 'invalid_source_edit', message, {index, path:edit?.path ?? edit?.from ?? null}); };
    try {
      const fields = {write:['path','text'], replace:['path','oldText','newText'], delete:['path'], move:['from','to'], attach:['path','sha256']};
      if (!edit || !Object.hasOwn(fields, edit.op) || Object.keys(edit).some(k=>k!=='op' && !fields[edit.op].includes(k))) error('Unknown edit or field.');
      const path = sourcePath(edit.path ?? edit.from);
      const entry = output.get(path);
      if (entry && !['100644','100755'].includes(entry.mode)) error('Only regular source files can be edited.');
      if (edit.op === 'delete' || edit.op === 'move' || edit.op === 'replace') {
        if (!entry) error('The file does not exist.');
      }
      if (edit.op === 'move') {
        const to = sourcePath(edit.to);
        if (output.has(to)) error('The destination exists.');
        output.delete(path);
        output.set(to, entry);
        continue;
      }
      if (edit.op === 'delete') {
        output.delete(path);
        continue;
      }
      let bytes;
      if (edit.op === 'attach') {
        if (typeof attachment !== 'function' || !/^[a-f0-9]{64}$/.test(edit.sha256)) error('Select a registered project attachment by SHA-256.');
        bytes = await attachment(edit.sha256);
        if (!(bytes instanceof Uint8Array)) error('The attachment is unavailable in this project.');
      } else {
        let value = edit.text;
        if (edit.op === 'replace') {
          const before = readSourceText(await readBlob(entry.oid));
          if (before === null || typeof edit.oldText !== 'string' || !edit.oldText || typeof edit.newText !== 'string') error('An exact replacement requires UTF-8 text and a nonempty search string.');
          const position = before.indexOf(edit.oldText);
          if (position < 0 || before.indexOf(edit.oldText, position + 1) !== -1) error('The text must match exactly once.');
          value = before.slice(0,position) + edit.newText + before.slice(position + edit.oldText.length);
        }
        if (typeof value !== 'string') error('Supply UTF-8 file text.');
        bytes = new TextEncoder().encode(value);
      }
      output.set(path,{mode:entry?.mode ?? '100644',oid:await writeBlob(bytes)});
    } catch (cause) {
      if (cause.code === 'invalid_source_path') error(cause.message);
      throw cause;
    }
  }
  for (const path of output.keys()) {
    const parts = path.split('/');
    while (parts.length > 1) {
      parts.pop();
      if (output.has(parts.join('/'))) throw projectError(400,'invalid_source_edit','A file collides with a directory.',{path});
    }
  }
  return output;
}

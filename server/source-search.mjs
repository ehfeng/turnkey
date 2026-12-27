// Each page walks part of the immutable tree. Parent offsets let the next call
// resume deep in that tree without scanning the completed siblings again.
import {projectError} from '../shared/project.mjs';
import {readSourceText, sourcePath} from './source-paths.mjs';

const maxFileBytes = 1024 * 1024;
const maxDepth = 24;
const invalidCursor = () => { throw projectError(400, 'invalid_cursor', 'Use the cursor from the same file search and draft version.'); };
const directoryDepth = path => path ? path.split('/').length : 0;

function resume(cursor, scope) {
  const root = scope[3];
  if (cursor === undefined) return {directory:root, offsets:[0], line:0};
  let parsed;
  try { parsed = JSON.parse(cursor); } catch { invalidCursor(); }
  if (!Array.isArray(parsed) || parsed.length !== 4 || JSON.stringify(parsed[0]) !== JSON.stringify(scope)) invalidCursor();
  const [, directory, offsets, line] = parsed;
  if (typeof directory !== 'string' || directory.length > 2048 ||
      (root && directory !== root && !directory.startsWith(root + '/'))) invalidCursor();
  sourcePath(directory, true);
  const depth = directoryDepth(directory);
  if (depth > maxDepth || !Array.isArray(offsets) || offsets.length !== depth - directoryDepth(root) + 1 ||
      !offsets.every(index => Number.isSafeInteger(index) && index >= 0) ||
      !Number.isSafeInteger(line) || line < 0 || line > maxFileBytes) invalidCursor();
  return {directory, offsets, line};
}

// Only authorable, repository-relative names can become search results. Git may
// also contain paths with controls, colons, or other unsupported characters.
function childPath(directory, name) {
  if (name.includes('/')) return null;
  try { return sourcePath(directory ? directory + '/' + name : name); }
  catch (error) { if (error.code !== 'invalid_source_path') throw error; }
  return null;
}

function appendMatches(text, path, query, line, matches, limit) {
  const lines = text.split('\n');
  if (line > lines.length) invalidCursor();
  while (line < lines.length) {
    const value = lines[line++], column = value.indexOf(query);
    if (column < 0) continue;
    const start = Math.max(0, column - 64);
    const excerpt = value.slice(start, column + query.length + 96).replace(/\r$/, '');
    matches.push({path, line, column:column + 1, excerpt});
    if (matches.length === limit && line < lines.length) return line;
  }
  return 0;
}

export async function searchSourceFiles(repository, commit, {workingCopyId, draftVersion, query, directory:root = '', limit = 25, cursor}) {
  sourcePath(root, true);
  if (directoryDepth(root) > maxDepth) throw projectError(400, 'invalid_search_directory', 'Search directories up to 24 levels deep.');
  if (typeof query !== 'string' || !query.trim() || query.length > 256 || /[\u0000-\u001f\u007f]/.test(query) ||
      !Number.isInteger(limit) || limit < 1 || limit > 100) throw projectError(400, 'invalid_search', 'Provide a single-line literal query and a result limit from 1 to 100.');
  const scope = [workingCopyId, draftVersion, query, root];
  const position = resume(cursor, scope);
  const search = reader => searchPage(reader, commit, scope, position, limit);
  return typeof repository.withReader==='function' ? repository.withReader(search) : search(repository);
}

async function searchPage(repository, commit, scope, position, limit) {
  const [, draftVersion, query] = scope;
  let {directory, offsets, line} = position;
  const matches = [], skipped = {oversized:0, binary:0, unsupported:0};
  const page = nextCursor => ({sourceCommit:commit, draftVersion, matches, skipped, nextCursor});
  const more = () => page(JSON.stringify([scope, directory, offsets, line]));
  const lists = new Map();
  // Keep page boundaries stable, budgeting for uncached ancestor and identity
  // lookups even when a repository can reuse them within this request.
  let operations = 48, bytesRead = 0, entriesLeft = 256;
  while (offsets.length) {
    let entries = lists.get(directory);
    if (!entries) {
      const cost = 4 + directoryDepth(directory);
      if (operations < cost) return more();
      operations -= cost;
      entries = await repository.list(commit, directory);
      entries = [...entries].sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      lists.set(directory, entries);
    }
    const depth = offsets.length - 1, index = offsets[depth];
    if (index > entries.length || (line && index === entries.length)) invalidCursor();
    if (index === entries.length) {
      offsets.pop();
      directory = directory.slice(0, Math.max(0, directory.lastIndexOf('/')));
      continue;
    }
    if (entriesLeft === 0) return more();
    entriesLeft--;
    const entry = entries[index], path = childPath(directory, entry.name);
    if (!path) {
      skipped.unsupported++;
      offsets[depth]++;
      continue;
    }
    if (entry.type === 'tree') {
      offsets[depth]++;
      if (directoryDepth(path) > maxDepth) { skipped.unsupported++; continue; }
      directory = path;
      offsets.push(0);
      continue;
    }
    // Git lists executables as blobs. Artifacts can report a distinct exec type.
    const mode = typeof entry.mode === 'number' ? entry.mode.toString(8) : entry.mode;
    if (!['blob','exec'].includes(entry.type) || !['100644','100755'].includes(mode)) {
      skipped.unsupported++;
      offsets[depth]++;
      continue;
    }
    if (operations < 3 || bytesRead + maxFileBytes > 4 * maxFileBytes) return more();
    operations -= 3;
    const bytes = await repository.readLimited(commit, path, maxFileBytes);
    const firstLine = line;
    line = 0;
    if (bytes === null) {
      skipped.oversized++;
    } else {
      bytesRead += bytes.byteLength;
      const text = readSourceText(bytes);
      if (text === null) skipped.binary++;
      else line = appendMatches(text, path, query, firstLine, matches, limit);
    }
    if (line === 0) offsets[depth]++;
    if (matches.length === limit) return more();
  }
  return page(null);
}

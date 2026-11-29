// Only files produced by the installed Turnkey build are registered as executable
// viewer assets. Uploaded documents are always served through the private blob API.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inventoryViewer } from './project-viewer-build.mjs';

export async function retainLocalViewer({ webRoot, blobRoot, projectId, sql, transaction }) {
  const {buildId:id,files:entries} = await inventoryViewer(webRoot,async ({sha256},bytes)=>{
    try {
      await writeFile(join(blobRoot, sha256), bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  });
  sql.exec(
    'CREATE TABLE IF NOT EXISTS project_viewer_files(project TEXT NOT NULL,build TEXT NOT NULL,path TEXT NOT NULL,sha256 TEXT NOT NULL,PRIMARY KEY(project,build,path))',
  );
  transaction(() => {
    for (const file of entries) {
      sql.exec(
        'INSERT OR IGNORE INTO project_retained_blobs VALUES (?,?,?,?)',
        projectId,
        file.sha256,
        file.mimeType,
        file.byteLength,
      );
      sql.exec(
        'INSERT OR IGNORE INTO project_viewer_files VALUES (?,?,?,?)',
        projectId,
        id,
        file.path,
        file.sha256,
      );
    }
  });
  return {
    id,
    lookup(build, path) {
      const row = sql.exec(
        'SELECT v.sha256, b.mime_type FROM project_viewer_files v JOIN project_retained_blobs b ON b.project=v.project AND b.sha256=v.sha256 WHERE v.project=? AND v.build=? AND v.path=?',
        projectId,
        build,
        path,
      )[0];
      return row ?? null;
    },
  };
}

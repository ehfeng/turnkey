"""Reconstruct an externally downloaded coordinator export and compare history to both source databases."""
from pathlib import Path
import hashlib,json,sqlite3,sys
def compare(staged,original,manifest,pages,out):
    spec=json.loads((Path(__file__).parent/'tables.json').read_text())
    if out.exists():raise ValueError('Choose a new output database.')
    hosted=sqlite3.connect(out)
    hosted.execute('ATTACH DATABASE ? AS staged',(str(staged.resolve()),))
    hosted.execute('ATTACH DATABASE ? AS original',(str(original.resolve()),))
    project=manifest['project']
    stats={}
    for name,columns in spec.items():
        ddl=hosted.execute("SELECT sql FROM staged.sqlite_master WHERE type='table' AND name=?",(name,)).fetchone()
        if not ddl:
            if manifest['tables'][name]:raise ValueError('Source schema mismatch')
            continue
        hosted.execute(ddl[0])
        for i,chunk in enumerate(manifest['tables'][name]):
            data=(pages/name/(str(i)+'.json')).read_bytes()
            if hashlib.sha256(data).hexdigest()!=chunk['sha256']:raise ValueError('Invalid external export '+name)
            rows=json.loads(data)
            hosted.executemany('INSERT INTO main.'+name+' VALUES('+','.join('?' for _ in columns)+')',rows)
        csv=','.join(columns)
        query='SELECT '+csv+' FROM {}.'+name+' WHERE project=?'
        for a,b in [('main','staged'),('staged','main')]:
            if hosted.execute('SELECT 1 FROM ('+query.format(a)+' EXCEPT '+query.format(b)+') LIMIT 1',(project,project)).fetchone():
                raise ValueError('Hosted export differs from approved staging source: '+name)
        stats[name]=hosted.execute('SELECT COUNT(*) FROM main.'+name).fetchone()[0]
    def count(schema,name):return hosted.execute('SELECT COUNT(*) FROM '+schema+'.'+name+' WHERE project=?',(project,)).fetchone()[0]
    # Include the recorded ordinal, immutable revision metadata and each component's byte-for-byte JSON.
    for table in ['project_revisions','project_components','project_checkpoints','project_legacy_links','project_source_entries','project_operations','project_events','project_retained_blobs','project_viewer_files']:
        cols=','.join(spec[table])
        query='SELECT '+cols+' FROM {}.'+table+' WHERE project=?'
        if hosted.execute('SELECT 1 FROM ('+query.format('original')+' EXCEPT '+query.format('main')+') LIMIT 1',(project,project)).fetchone():
            raise ValueError('Lost or altered original history: '+table)
    before=dict(hosted.execute('SELECT name,head FROM original.project_branches WHERE project=?',(project,)))
    after=dict(hosted.execute('SELECT name,head FROM main.project_branches WHERE project=?',(project,)))
    if before.keys()!=after.keys(): raise ValueError('Original branch names changed.')
    changed={}
    for branch,previous in before.items():
        tip=after[branch]
        if tip==previous:continue
        stack=[tip];seen=set()
        while stack:
            n=stack.pop()
            if n==previous:break
            if n in seen:continue
            seen.add(n)
            row=hosted.execute('SELECT document FROM main.project_revisions WHERE project=? AND id=?',(project,n)).fetchone()
            if not row:raise ValueError('Unknown hosted ancestor')
            stack.extend(json.loads(row[0])['parentRevisionIds'])
        else:raise ValueError('Migrated branch does not descend from its original head.')
        changed[branch]={'before':previous,'after':tip}
    hosted.commit()
    if hosted.execute('PRAGMA main.integrity_check').fetchone()[0]!='ok':raise ValueError('Hosted SQLite integrity check failed.')
    result={'counts':stats,'originalRevisions':count('original','project_revisions'),'originalBranches':len(before),'advancedBranches':changed,'integrityCheck':'ok'}
    hosted.close()
    return result
if __name__=='__main__':
    print(json.dumps(compare(Path(sys.argv[1]),Path(sys.argv[2]),json.loads(Path(sys.argv[3]).read_bytes()),Path(sys.argv[4]),Path(sys.argv[5]))))

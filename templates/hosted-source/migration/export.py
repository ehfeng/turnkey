"""Export one project's accepted history and content to an operator-only transfer directory."""
from pathlib import Path
import hashlib, json, sqlite3, sys

def encoded(value):
    return json.dumps(value,ensure_ascii=False,separators=(',',':')).encode()

def digest(value):
    return hashlib.sha256(value).hexdigest()

def export(root, project, dest,previous=()):
    db=sqlite3.connect('file:'+str(root.resolve()/'project.sqlite')+'?mode=ro',uri=True)
    db.execute('BEGIN')
    tables=json.loads((Path(__file__).parent/'tables.json').read_bytes())
    dest.mkdir(mode=0o700,parents=True,exist_ok=True)
    def save(data):
        key=digest(data)
        path=dest/key
        if not path.exists():path.write_bytes(data)
        return key
    manifest={'version':1,'project':project,'tables':{},'packs':[]}
    for name,columns in tables.items():
        entries=[]
        manifest['tables'][name]=entries
        available=list(db.execute('pragma table_info('+name+')'))
        if not available:continue
        if [row[1] for row in available]!=columns or 'project' not in columns:raise ValueError('Unexpected schema for '+name)
        keys=sorted((r[5],r[1]) for r in available if r[5])
        sql='SELECT '+','.join(columns)+' FROM '+name+' WHERE project=? ORDER BY '+','.join(k for _,k in keys)
        current=[];size=0
        def chunk():
            if current:entries.append({'sha256':save(encoded(current)),'count':len(current)})
        for row in db.execute(sql,(project,)):
            cost=len(encoded(row))
            if current and (size+cost>1024*1024 or len(current)>=250):chunk();current=[];size=0
            current.append(row);size+=cost
        chunk()
    paths={}
    blobs=db.execute('SELECT sha256,byte_length FROM project_retained_blobs WHERE project=?',(project,))
    for sha,size in blobs:paths['projects/'+project+'/blobs/'+sha]=(root/'blobs'/sha,sha,size)
    source_outputs=set()
    for row, in db.execute("SELECT content FROM project_components WHERE project=? AND kind='source'",(project,)):
        source_outputs.add(json.loads(row)['build']['outputId'])
    for out in sorted(source_outputs):
        source=root/'source-previews'/out
        inventory=json.loads((source/'manifest.json').read_bytes())
        if digest(encoded(dict(sorted(inventory['files'].items()))))!=out:raise ValueError('Preview inventory mismatch')
        pref='turnkey-source/'+project
        # Store the exact manifest read by serveCloudflareSourcePreview.
        manifest_file=source/'manifest.json'
        paths[pref+'/manifests/'+out]=(manifest_file,digest(manifest_file.read_bytes()),manifest_file.stat().st_size)
        for path,sha in inventory['files'].items():
            if path not in ['index.html','viewer.js','viewer.css','scene.json'] and path!='blobs/'+sha:raise ValueError('Invalid preview entry')
            file=source/path
            paths[pref+'/files/'+sha]=(file,sha,file.stat().st_size)
    if previous:
        stored={};prior_hash=None
        for file in reversed(previous):
            prior_raw=file.read_bytes();prior=json.loads(prior_raw)
            if prior['project']!=project or prior.get('reuseManifest',{}).get('sha256')!=prior_hash:
                raise ValueError('Supply the sealed transfer chain for this project, newest first.')
            for pack in prior['packs']:
                stored.update((key,sha) for key,sha,_,_ in pack['files'])
            prior_hash=digest(prior_raw)
        keep={key:item for key,item in paths.items() if stored.get(key)!=item[1]}
        manifest['reuseManifest']={'sha256':prior_hash,'unchangedObjects':len(paths)-len(keep)}
        paths=keep
    entries=[];pack=bytearray()
    def flush():
        if entries:
            manifest['packs'].append({'sha256':save(pack),'files':entries.copy()})
            entries.clear();pack.clear()
    for key,(file,sha,size) in sorted(paths.items()):
        data=file.read_bytes()
        if digest(data)!=sha or len(data)!=size:raise ValueError('Corrupt retained bytes at '+str(file))
        if entries and (len(pack)+size>8*1024*1024 or len(entries)>=500):flush()
        entries.append([key,sha,len(pack),size]);pack.extend(data)
    flush()
    manifest['heads']={row[0]:row[1] for row in db.execute('SELECT name,head FROM project_branches WHERE project=?',(project,))}
    manifest['outputs']=sorted(source_outputs)
    raw=encoded(manifest); sha=save(raw)
    (dest/'manifest.sha256').write_text(sha)
    print('Manifest',sha,'rows',{k:sum(c['count'] for c in v) for k,v in manifest['tables'].items()},'packs',len(manifest['packs']))
    return sha
if __name__=='__main__':export(Path(sys.argv[1]),sys.argv[2],Path(sys.argv[3]),[Path(p) for p in sys.argv[4:]])

"""Upload hashed migration input, or download a coordinator's exported rows for an independent check."""
import argparse, hashlib, json, os, time, urllib.error, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('action',choices=['upload','download'])
    p.add_argument('directory',type=Path)
    p.add_argument('--account',required=True)
    p.add_argument('--bucket',required=True,help='Private operator-only R2 bucket')
    p.add_argument('--manifest',help='Manifest SHA-256 for a download')
    args=p.parse_args()
    base='https://api.cloudflare.com/client/v4/accounts/'+urllib.parse.quote(args.account,safe='')+'/r2/buckets/'+urllib.parse.quote(args.bucket,safe='')+'/'
    headers={'Authorization':'Bearer '+os.environ['CLOUDFLARE_API_TOKEN'],'User-Agent':'TurnkeyMigration/1.0','Content-Type':'application/octet-stream'}
    def request(path,data=None):
        for attempt in range(5):
            try:
                with urllib.request.urlopen(urllib.request.Request(base+path,headers=headers,data=data,method='PUT' if data is not None else 'GET'),timeout=120) as r:return r.read()
            except (urllib.error.URLError,TimeoutError) as error:
                if attempt==4 or getattr(error,'code',None) not in (None,429,500,502,503,504):raise
                time.sleep(2**attempt)
    if json.loads(request('domains/managed'))['result']['enabled'] or json.loads(request('domains/custom'))['result']['domains']:
        raise RuntimeError('Operator transfer storage must have public access disabled.')
    directory=args.directory
    if args.action=='upload':
        manifest_hash=(directory/'manifest.sha256').read_text().strip()
        manifest=json.loads((directory/manifest_hash).read_bytes())
        keys={manifest_hash,*[c['sha256'] for group in manifest['tables'].values() for c in group],*[b['sha256'] for b in manifest['packs']]}
        def upload(key):
            data=(directory/key).read_bytes()
            if hashlib.sha256(data).hexdigest()!=key:raise ValueError('Invalid local content hash.')
            request('objects/input/'+key,data)
        with ThreadPoolExecutor(max_workers=6) as pool:list(pool.map(upload,keys))
        print(manifest_hash)
    else:
        digest=args.manifest or ''
        if len(digest)!=64 or not all(c in '0123456789abcdef' for c in digest):raise ValueError('Supply the operator-approved manifest SHA-256.')
        raw=request('objects/input/'+digest)
        if hashlib.sha256(raw).hexdigest()!=digest:raise ValueError('Manifest digest mismatch.')
        manifest=json.loads(raw);directory.mkdir(mode=0o700,parents=True,exist_ok=True)
        (directory/'manifest.json').write_bytes(raw)
        approved=json.loads((Path(__file__).parent/'tables.json').read_bytes())
        if set(manifest['tables'])!=set(approved):raise ValueError('Unexpected project tables.')
        def download(job):
            name,i,sha=job
            relative=name+'/'+str(i)+'.json'
            data=request('objects/exports/'+digest+'/'+relative)
            if hashlib.sha256(data).hexdigest()!=sha:raise ValueError('Hosted table digest mismatch.')
            target=directory/relative;target.parent.mkdir(mode=0o700,parents=True,exist_ok=True);target.write_bytes(data)
        jobs=[(name,i,chunk['sha256']) for name,chunks in manifest['tables'].items() for i,chunk in enumerate(chunks)]
        with ThreadPoolExecutor(max_workers=6) as pool:list(pool.map(download,jobs))
        print('Verified and downloaded',len(jobs),'table pages.')
if __name__=='__main__':main()

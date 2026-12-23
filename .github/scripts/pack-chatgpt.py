"""Build the OpenAI directory upload from an explicit list of public files."""
import argparse
import json
import re
from pathlib import Path
from urllib.parse import urljoin, urlsplit
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

root = Path(__file__).resolve().parents[2]
source = root / 'plugins' / 'turnkey'
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--require-metadata', action='store_true', help='Fail if review or listing fields are missing')
parser.add_argument('--output', type=Path, default=root / 'dist')
args = parser.parse_args()

# Keep the ZIP independent of checkout timestamps and exclude even hidden app bindings.
files = {
    'plugin.json': (source / 'plugin.json').read_bytes(),
    'mcp.json': (source / 'mcp.json').read_bytes(),
    'assets/turnkey.png': (root / 'preview/brand/icon-1024.png').read_bytes(),
}
plugin = json.loads(files['plugin.json'])
version = plugin['version']
if plugin['name'] != 'turnkey' or not re.fullmatch(r'(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}', version):
    parser.error('Expected turnkey with a numeric major.minor.patch version')
settings = plugin['extensions']['com.openai']
if 'apps' in settings or 'apps' in plugin:
    parser.error('Private app bindings cannot be submitted')
server = json.loads(files['mcp.json'])['mcpServers']
if list(server) != ['turnkey'] or set(server['turnkey']) != {'type', 'url', 'extensions'}:
    parser.error('Expected only the public Turnkey server, without headers')

entry = server['turnkey']
remote = json.loads((root / 'server.json').read_bytes())['remotes'][0]
if entry['url'] != remote['url'] or entry['type'] != remote['type']:
    parser.error('The directory and registry must use the same account server')
auth = entry['extensions']['com.openai']['auth']
if (auth.get('type') != 'oauth' or auth.get('client') != {'mode': 'dcr'} or
        set(auth) != {'type', 'client', 'resource', 'authorizationServerBase', 'authorizationUrl',
                      'tokenUrl', 'registrationUrl', 'baseScopes', 'defaultScopes'}):
    parser.error('Expected public OAuth discovery settings only')
issuer = urljoin(entry['url'], '/oauth/account')
if auth['resource'] != entry['url'] or auth['authorizationServerBase'] != issuer:
    parser.error('OAuth resource and issuer must match the account MCP endpoint')
if (auth['authorizationUrl'], auth['tokenUrl'], auth['registrationUrl']) != (
        issuer + '/authorize', issuer + '/token', issuer + '/register'):
    parser.error('OAuth endpoints must match the account issuer')

missing = []
for group, keys in {
    'interface': ['developerName', 'websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL'],
    'review': ['commerce', 'demo_recording_url'],
    'publication': ['countries', 'release_notes'],
}.items():
    for key in keys:
        value = settings[group].get(key)
        field = group + '.' + key
        if value is None or (isinstance(value, str) and not value.strip()):
            missing.append(field)
        elif key == 'commerce':
            if not isinstance(value, bool):
                parser.error(field + ' must be a boolean')
        elif key == 'countries':
            if not isinstance(value, list) or not all(re.fullmatch('[A-Z]{2}', code) for code in value):
                parser.error(field + ' must be an array of two-letter country codes')
        elif not isinstance(value, str):
            parser.error(field + ' must be text')
        elif key.endswith(('URL', '_url')):
            url = urlsplit(value)
            if url.scheme != 'https' or not url.hostname or url.username is not None or len(value) > 1024:
                parser.error(field + ' requires an HTTPS URL without credentials')
if settings['review'].get('commerce') and not settings['review'].get('commerce_description'):
    missing.append('review.commerce_description')
if missing:
    message = 'Missing publication metadata: ' + ', '.join(missing)
    if args.require_metadata:
        parser.error(message)
    print(message)

args.output.mkdir(parents=True, exist_ok=True)
target = args.output / ('turnkey-' + version + ('-draft' if missing else '') + '.zip')
with ZipFile(target, 'w') as archive:
    for name, data in files.items():
        archive.writestr(ZipInfo(name), data, compress_type=ZIP_DEFLATED)
with ZipFile(target) as archive:
    if archive.namelist() != list(files) or any(archive.read(k) != v for k, v in files.items()):
        raise RuntimeError('Unexpected plugin archive content')
print(target)

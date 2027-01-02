#!/usr/bin/env python3
# Esegue uno script server-side da file su un'istanza, via `now-sdk exec` (stesso percorso del MCP jarvis).
# Le credenziali si leggono da ~/.config/jarvis/instances.json e passano solo come variabili d'ambiente:
# mai su argv, mai su stdout, mai nel progetto.
# Uso: python3 -I tools/snexec.py <instance> <script.js> [--reason R] [--timeout MS] [--scope S]
import json, os, subprocess, sys


def main():
    a = sys.argv[1:]
    if len(a) < 2:
        print('usage: snexec.py <instance> <script.js> [--reason R] [--timeout MS] [--scope S]', file=sys.stderr)
        return 2
    inst, path = a[0], a[1]
    opts = {'--reason': 'npu:deploy', '--timeout': '170000', '--scope': 'global'}
    rest = a[2:]
    for i in range(0, len(rest) - 1, 2):
        if rest[i] in opts:
            opts[rest[i]] = rest[i + 1]
    cfg = json.load(open(os.path.expanduser('~/.config/jarvis/instances.json')))['instances'].get(inst)
    if not cfg:
        print('unknown instance ' + inst, file=sys.stderr)
        return 2
    env = dict(os.environ)
    env.update({
        'SN_SDK_NODE_ENV': 'SN_SDK_CI_INSTALL',
        'SN_SDK_AUTH_TYPE': 'basic',
        'SN_SDK_INSTANCE_URL': 'https://%s.service-now.com' % cfg['instance'],
        'SN_SDK_USER': cfg['username'],
        'SN_SDK_USER_PWD': cfg['password'],
    })
    script = open(path, encoding='utf-8').read()
    args = ['now-sdk', 'exec', '-o', 'json', '--scope', opts['--scope'], '--reason', opts['--reason'],
            '--timeout', opts['--timeout']]
    p = subprocess.run(args, input=script, capture_output=True, text=True, env=env,
                       timeout=int(opts['--timeout']) / 1000 + 60)
    res = None
    for line in reversed([l.strip() for l in p.stdout.splitlines() if l.strip()]):
        if line.startswith('{'):
            try:
                res = json.loads(line)
            except ValueError:
                pass
            break
    if res is None:
        # niente JSON: mostra solo le ultime righe, ripulite da eventuali segreti
        tail = (p.stdout + '\n' + p.stderr).replace(cfg['password'], '***')[-1500:]
        print('NO JSON (exit %s)\n%s' % (p.returncode, tail))
        return 1
    for o in res.get('output') or []:
        print(o)
    for e in res.get('errors') or []:
        print('ERROR ' + str(e))
    if res.get('error'):
        print('ERROR ' + json.dumps(res.get('error'))[:1500])
    print('-- ok=%s history=%s scope=%s' % (res.get('ok'), res.get('executionHistoryId'), res.get('scopeId', res.get('scope'))))
    return 0 if res.get('ok') else 1


if __name__ == '__main__':
    sys.exit(main())

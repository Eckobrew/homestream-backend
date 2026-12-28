#!/usr/bin/env python3
"""Publish trusted CT filesystem + thin-pool headroom; failures leave data to expire."""
import argparse
import json
import subprocess
import sys
import time
from decimal import Decimal


def run(args):
    return subprocess.run(args, check=True, text=True, capture_output=True, timeout=12).stdout


def measure(downloads_ct, thin_pool, execute=run, now=time.time):
    raw = execute(['pct', 'exec', str(downloads_ct), '--', 'stat', '-f', '-c', '%S %a %b', '/incomplete'])
    block_size, available, total = map(int, raw.strip().splitlines()[-1].split())
    if block_size <= 0 or not 0 <= available <= total or total <= 0:
        raise ValueError('Invalid incomplete filesystem statistics')
    raw = execute(['lvs', '--reportformat', 'json', '--units', 'b', '--nosuffix',
                   '-o', 'lv_size,data_percent,metadata_percent,segtype', '--', thin_pool])
    rows = json.loads(raw)['report'][0]['lv']
    if len(rows) != 1 or rows[0]['segtype'] != 'thin-pool':
        raise ValueError('Expected exactly one thin pool')
    pool = rows[0]
    size, used, metadata = (Decimal(pool[key].strip()) for key in ('lv_size', 'data_percent', 'metadata_percent'))
    if not all(value.is_finite() for value in (size, used, metadata)) or size <= 0 or not 0 <= used <= 100 or not 0 <= metadata <= 100:
        raise ValueError('Invalid thin-pool statistics')
    # Pool metadata exhaustion is separate from data-block exhaustion: fail closed early.
    pool_free = int(size * (100 - used) / 100) if metadata < 80 else 0
    return {'observedAt': int(now() * 1000), 'freeBytes': available * block_size,
            'totalBytes': total * block_size, 'thinPoolFreeBytes': pool_free,
            'thinPoolMetadataPercent': float(metadata)}


WRITER = r"""
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
const value=JSON.parse(process.argv[1]);
for(const key of ['observedAt','freeBytes','totalBytes','thinPoolFreeBytes'])
  if(!Number.isFinite(value[key])||value[key]<0)throw Error('Invalid storage telemetry');
const dir='/run/homestream',target=dir+'/incomplete-telemetry.json',temp=target+'.'+process.pid+'.tmp';
const gid=Number(execFileSync('id',['-g','homestream'],{encoding:'utf8'}).trim());
fs.mkdirSync(dir,{recursive:true,mode:0o750});fs.chownSync(dir,0,gid);fs.chmodSync(dir,0o750);
try{fs.writeFileSync(temp,JSON.stringify(value)+'\n',{mode:0o640,flag:'wx'});fs.chmodSync(temp,0o640);fs.chownSync(temp,0,gid);fs.renameSync(temp,target);}
finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--downloads-ct', type=int, required=True)
    parser.add_argument('--app-ct', type=int, required=True)
    parser.add_argument('--thin-pool', required=True)
    parser.add_argument('--print-only', action='store_true')
    parser.add_argument('--node', default='node', help='Node executable inside the app container (resolved through PATH by default)')
    args = parser.parse_args()
    if args.downloads_ct <= 0 or args.app_ct <= 0:
        parser.error('Container identifiers must be positive')
    snapshot = measure(args.downloads_ct, args.thin_pool)
    if not args.print_only:
        subprocess.run(['pct', 'exec', str(args.app_ct), '--',
                        args.node, '--input-type=module', '-e', WRITER, json.dumps(snapshot)],
                       text=True, check=True, timeout=12, capture_output=True)
    print(json.dumps(snapshot))


if __name__ == '__main__':
    try:
        main()
    except (subprocess.SubprocessError, OSError, ValueError, KeyError, ArithmeticError) as error:
        code = f' (exit {error.returncode})' if isinstance(error, subprocess.CalledProcessError) else ''
        print(f'Telemetry unavailable: {type(error).__name__}{code}; previous report will expire', file=sys.stderr)
        sys.exit(1)

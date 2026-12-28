#!/usr/bin/env python3
"""Publish trusted whole-Proxmox-node CPU/RAM/PSI telemetry; failures let reports expire."""
import argparse
import json
import os
import re
import subprocess
import sys
import time


def _read_text(path):
    with open(path, encoding='utf-8') as f:
        return f.read()


def _parse_cpu_times(stat_text):
    for line in stat_text.splitlines():
        if line.startswith('cpu '):
            parts = line.split()[1:]
            values = [int(p) for p in parts[:8]]
            if len(values) < 4:
                raise ValueError('Incomplete /proc/stat cpu line')
            idle = values[3] + (values[4] if len(values) > 4 else 0)
            total = sum(values)
            return idle, total
    raise ValueError('Missing cpu line in /proc/stat')


def _parse_meminfo(text):
    fields = {}
    for line in text.splitlines():
        m = re.match(r'^([A-Za-z0-9_()]+):\s+(\d+)\s*kB', line.strip())
        if m:
            fields[m.group(1)] = int(m.group(2)) * 1024
    total = fields.get('MemTotal', 0)
    avail = fields.get('MemAvailable')
    if avail is None:
        avail = fields.get('MemFree', 0) + fields.get('Buffers', 0) + fields.get('Cached', 0)
    swap_total = fields.get('SwapTotal', 0)
    swap_free = fields.get('SwapFree', 0)
    if total <= 0 or avail < 0 or avail > total:
        raise ValueError('Invalid /proc/meminfo statistics')
    swap_used = max(0, swap_total - swap_free) if swap_total >= swap_free else 0
    return total, avail, swap_total, swap_used


def _parse_loadavg(text):
    parts = text.strip().split()
    if len(parts) < 2:
        raise ValueError('Invalid /proc/loadavg')
    load1, load5 = float(parts[0]), float(parts[1])
    if load1 < 0 or load5 < 0:
        raise ValueError('Negative load average')
    return load1, load5


def _parse_psi_some_avg10(text):
    for line in text.splitlines():
        if line.startswith('some '):
            m = re.search(r'avg10=([0-9]+(?:\.[0-9]+)?)', line)
            if m:
                return float(m.group(1))
    return 0.0


def _parse_zfs_reclaimable(text):
    size = None
    c_min = None
    for line in text.splitlines():
        parts = line.split()
        if len(parts) >= 3:
            if parts[0] == 'size':
                size = int(parts[2])
            elif parts[0] == 'c_min':
                c_min = int(parts[2])
    if size is None or c_min is None:
        return 0
    return max(0, size - c_min)


def measure(sample_seconds=0.5, read_file=_read_text, sleep=time.sleep, now=time.time, cpu_count=None):
    if sample_seconds < 0:
        raise ValueError('sample_seconds must be non-negative')
    stat1 = read_file('/proc/stat')
    if sample_seconds > 0:
        sleep(sample_seconds)
    stat2 = read_file('/proc/stat')
    idle1, total1 = _parse_cpu_times(stat1)
    idle2, total2 = _parse_cpu_times(stat2)
    delta_total = total2 - total1
    delta_idle = idle2 - idle1
    if delta_total <= 0 or delta_idle < 0 or delta_idle > delta_total:
        raise ValueError('Invalid /proc/stat delta')
    cpu_pct = round((1.0 - (delta_idle / delta_total)) * 100.0, 2)

    load1, load5 = _parse_loadavg(read_file('/proc/loadavg'))
    mem_total, mem_avail, swap_total, swap_used = _parse_meminfo(read_file('/proc/meminfo'))

    zfs_reclaimable = 0
    try:
        zfs_reclaimable = _parse_zfs_reclaimable(read_file('/proc/spl/kstat/zfs/arcstats'))
    except (OSError, ValueError):
        zfs_reclaimable = 0

    effective_avail = min(mem_total, mem_avail + zfs_reclaimable)
    mem_used_pct = round((1.0 - (effective_avail / mem_total)) * 100.0, 2)

    cpu_psi = 0.0
    try:
        cpu_psi = _parse_psi_some_avg10(read_file('/proc/pressure/cpu'))
    except (OSError, ValueError):
        cpu_psi = 0.0

    mem_psi = 0.0
    try:
        mem_psi = _parse_psi_some_avg10(read_file('/proc/pressure/memory'))
    except (OSError, ValueError):
        mem_psi = 0.0

    cores = max(1, int(cpu_count if cpu_count is not None else (os.cpu_count() or 1)))
    return {
        'observedAt': int(now() * 1000),
        'cpuCount': cores,
        'cpuPercent': cpu_pct,
        'load1': round(load1, 2),
        'load5': round(load5, 2),
        'memTotalBytes': mem_total,
        'memAvailableBytes': mem_avail,
        'effectiveAvailableBytes': effective_avail,
        'memUsedPercent': mem_used_pct,
        'swapTotalBytes': swap_total,
        'swapUsedBytes': swap_used,
        'cpuPsiAvg10': round(cpu_psi, 2),
        'memPsiAvg10': round(mem_psi, 2),
    }


WRITER = r"""
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
const value=JSON.parse(process.argv[1]);
for(const key of ['observedAt','cpuCount','cpuPercent','load1','memTotalBytes','memAvailableBytes','memUsedPercent','swapUsedBytes','cpuPsiAvg10','memPsiAvg10'])
  if(!Number.isFinite(value[key])||value[key]<0)throw Error('Invalid host telemetry');
const dir='/run/homestream',target=dir+'/host-telemetry.json',temp=target+'.'+process.pid+'.tmp';
const gid=Number(execFileSync('id',['-g','homestream'],{encoding:'utf8'}).trim());
fs.mkdirSync(dir,{recursive:true,mode:0o750});fs.chownSync(dir,0,gid);fs.chmodSync(dir,0o750);
try{fs.writeFileSync(temp,JSON.stringify(value)+'\n',{mode:0o640,flag:'wx'});fs.chmodSync(temp,0o640);fs.chownSync(temp,0,gid);fs.renameSync(temp,target);}
finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app-ct', type=int, required=True)
    parser.add_argument('--sample-seconds', type=float, default=0.5)
    parser.add_argument('--print-only', action='store_true')
    parser.add_argument('--node', default='node', help='Node executable inside the app container')
    args = parser.parse_args()
    if args.app_ct <= 0:
        parser.error('Container identifier must be positive')
    snapshot = measure(sample_seconds=args.sample_seconds)
    if not args.print_only:
        subprocess.run(
            ['pct', 'exec', str(args.app_ct), '--', args.node, '--input-type=module', '-e', WRITER, json.dumps(snapshot)],
            text=True,
            check=True,
            timeout=12,
            capture_output=True,
        )
    print(json.dumps(snapshot))


if __name__ == '__main__':
    try:
        main()
    except (subprocess.SubprocessError, OSError, ValueError, KeyError, ArithmeticError) as error:
        code = f' (exit {error.returncode})' if isinstance(error, subprocess.CalledProcessError) else ''
        print(f'Host telemetry unavailable: {type(error).__name__}{code}; previous report will expire', file=sys.stderr)
        sys.exit(1)

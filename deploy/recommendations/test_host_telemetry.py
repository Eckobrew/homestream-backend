import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('host_telemetry', Path(__file__).with_name('host-telemetry.py'))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class HostTelemetryTests(unittest.TestCase):
    def test_measure_computes_cpu_mem_zfs_arc_and_psi(self):
        reads = {
            '/proc/stat': [
                'cpu  1000 0 200 8800 0 0 0 0\n',
                'cpu  1400 0 300 9300 0 0 0 0\n',
            ],
            '/proc/loadavg': ['1.25 0.90 0.80 1/200 1234\n'],
            '/proc/meminfo': [
                'MemTotal:       33554432 kB\n'
                'MemAvailable:   10485760 kB\n'
                'SwapTotal:       8388608 kB\n'
                'SwapFree:        8126464 kB\n'
            ],
            '/proc/spl/kstat/zfs/arcstats': [
                '12 1 0x01 100 100 100 100\n'
                'name type data\n'
                'c_min 4 1073741824\n'
                'size 4 3221225472\n'
            ],
            '/proc/pressure/cpu': ['some avg10=1.50 avg60=1.20 avg300=0.80 total=123\n'],
            '/proc/pressure/memory': ['some avg10=0.40 avg60=0.20 avg300=0.10 total=45\n'],
        }
        indices = {}

        def fake_read(path):
            seq = reads[path]
            idx = indices.get(path, 0)
            indices[path] = idx + 1
            return seq[min(idx, len(seq) - 1)]

        snap = mod.measure(sample_seconds=0.1, read_file=fake_read, sleep=lambda _: None, now=lambda: 1797200000.0, cpu_count=8)
        self.assertEqual(snap['observedAt'], 1797200000000)
        self.assertEqual(snap['cpuCount'], 8)
        # Delta busy = 500, delta idle = 500, total = 1000 -> 50%
        self.assertEqual(snap['cpuPercent'], 50.0)
        self.assertEqual(snap['load1'], 1.25)
        self.assertEqual(snap['swapUsedBytes'], (8388608 - 8126464) * 1024)
        # Reclaimable ARC = 2 GiB -> effective available = 10 GiB + 2 GiB = 12 GiB
        self.assertEqual(snap['effectiveAvailableBytes'], 12 * 1024 ** 3)
        self.assertEqual(snap['cpuPsiAvg10'], 1.5)
        self.assertEqual(snap['memPsiAvg10'], 0.4)

    def test_measure_fails_closed_on_invalid_meminfo(self):
        def bad_read(path):
            if path == '/proc/stat':
                return 'cpu  100 0 0 900 0 0 0 0\n'
            if path == '/proc/loadavg':
                return '0.5 0.5 0.5\n'
            if path == '/proc/meminfo':
                return 'MemTotal: 0 kB\nMemAvailable: 0 kB\n'
            raise FileNotFoundError(path)

        with self.assertRaises(ValueError):
            mod.measure(sample_seconds=0.0, read_file=bad_read, sleep=lambda _: None, cpu_count=4)


if __name__ == '__main__':
    unittest.main()

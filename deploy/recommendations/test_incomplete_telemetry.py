import importlib.util
import json
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('telemetry', Path(__file__).with_name('incomplete-telemetry.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class TelemetryTests(unittest.TestCase):
    def sample(self, metadata='1.50', used='40.00', filesystem='4096 20 40', kind='thin-pool'):
        def execute(args):
            if args[0] == 'pct':
                self.assertEqual(args[2], '109')
                return filesystem
            self.assertEqual(args[-1], 'pve/data')
            self.assertEqual(args[-2], '--')
            return json.dumps({'report': [{'lv': [{'lv_size': '1000', 'data_percent': used,
                                                  'metadata_percent': metadata, 'segtype': kind}]}]})
        return module.measure(109, 'pve/data', execute=execute, now=lambda: 1234.5)

    def test_uses_filesystem_headroom_and_shared_pool_free_bytes(self):
        self.assertEqual(self.sample(), {'observedAt': 1234500, 'freeBytes': 81920, 'totalBytes': 163840,
                                        'thinPoolFreeBytes': 600, 'thinPoolMetadataPercent': 1.5})

    def test_metadata_pressure_fails_closed(self):
        self.assertEqual(self.sample(metadata='80.01')['thinPoolFreeBytes'], 0)

    def test_invalid_or_wrong_volume_data_is_rejected(self):
        for kwargs in ({'used': 'NaN'}, {'used': '101'}, {'filesystem': '4096 50 40'}, {'kind': 'linear'}):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                self.sample(**kwargs)


if __name__ == '__main__':
    unittest.main()

'use strict';
// Exercise the generated rollback with failed gateway checks; no host services or files are changed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const source = fs.readFileSync(path.join(__dirname, 'upgrade-guest.sh'), 'utf8');
const template = source.split('cat > "$receipt/rollback.sh" <<ROLLBACK\n')[1]?.split('\nROLLBACK')[0];
assert.ok(template, 'generated rollback script must exist');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'homestream-rollback-test-'));
try {
  const bin = path.join(directory, 'bin'); fs.mkdirSync(bin);
  const script = template.replaceAll('$nginx_was_active', 'true').replaceAll('$nginx_was_enabled', 'true')
    .replaceAll('$old_was_enabled', 'true').replaceAll('$service', 'homestream.service');
  fs.writeFileSync(path.join(directory, 'rollback.sh'), script);
  fs.writeFileSync(path.join(bin, 'systemctl'), '#!/bin/sh\nprintf "%s\\n" "systemctl $*" >> "$ROLLBACK_TEST_LOG"\nif [ "$ROLLBACK_FAILURE" = reload ] && [ "$1" = reload ]; then exit 1; fi\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'nginx'), '#!/bin/sh\nprintf "%s\\n" "nginx $*" >> "$ROLLBACK_TEST_LOG"\nif [ "$ROLLBACK_FAILURE" = syntax ]; then exit 1; fi\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'rm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  for (const failure of ['syntax', 'reload']) {
    const log = path.join(directory, failure + '.log');
    execFileSync('bash', [path.join(directory, 'rollback.sh')], { env: { ...process.env, PATH: bin + ':' + process.env.PATH,
      ROLLBACK_TEST_LOG: log, ROLLBACK_FAILURE: failure }, stdio: 'pipe' });
    assert.match(fs.readFileSync(log, 'utf8'), /systemctl start homestream\.service/, `old service must restart after ${failure} failure`);
  }
  console.log('PASS: rollback restarts the old app after Nginx syntax and reload failures');
} finally { fs.rmSync(directory, { recursive: true, force: true }); }

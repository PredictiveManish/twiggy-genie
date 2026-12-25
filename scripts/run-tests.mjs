import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const target = process.argv[2] || 'src/tests/';
const dbFile = process.argv[3] || './data/test.db';

const resolved = path.resolve(target);
let files = [resolved];
if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
  files = fs.readdirSync(resolved)
    .filter((f) => f.endsWith('.test.js'))
    .sort()
    .map((f) => path.join(resolved, f));
}

const res = spawnSync(process.execPath, ['--test', ...files], {
  stdio: 'inherit',
  env: { ...process.env, DB_FILE: path.resolve(dbFile) },
});

process.exit(res.status ?? 1);

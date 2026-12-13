'use strict';

// Checks every SQL statement in src/ against a real database without running it: Postgres
// PREPAREs each one, which catches wrong column names, wrong types and syntax errors.
//   createdb sidechair_test && psql sidechair_test -f schema.sql && DATABASE_URL=postgresql:///sidechair_test node scripts/check-sql.js
// Needs only the psql command, not any npm packages.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const dir = path.join(__dirname, '..', 'src');
const SUITE_SQL = `SELECT s.*, u.is_owner AS owner_is_admin, u.name AS owner_name FROM suites s JOIN users u ON u.id = s.owner_id`;
const found = [];
for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
  const src = fs.readFileSync(path.join(dir, file), 'utf8');
  const re = /\.query\(\s*(`(?:[^`\\]|\\.)*`|'(?:[^'\\]|\\.)*')/g;
  let m;
  while ((m = re.exec(src))) {
    let sql = m[1].slice(1, -1).replace(/\\`/g, '`').replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    sql = sql.replace(/\$\{SUITE_SQL\}/g, SUITE_SQL);
    if (sql.includes('${')) continue; // built at run time, not checkable here
    if (!/^\s*(SELECT|INSERT|UPDATE|DELETE|WITH)\b/i.test(sql)) continue;
    found.push({ file, sql });
  }
}

let failures = 0;
found.forEach(({ file, sql }, i) => {
  const script = `PREPARE q${i} AS ${sql.trim().replace(/;\s*$/, '')};\n`;
  try {
    execFileSync('psql', [process.env.DATABASE_URL, '-X', '-q', '-v', 'ON_ERROR_STOP=1'], { input: script, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err) {
    failures += 1;
    console.error(`FAIL ${file} #${i}: ${String(err.stderr).trim().split('\n')[0]}\n  ${sql.trim().replace(/\s+/g, ' ').slice(0, 160)}`);
  }
});
console.log(`${found.length - failures} of ${found.length} statements are valid.`);
process.exit(failures ? 1 : 0);

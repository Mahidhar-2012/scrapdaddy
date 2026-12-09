/* Runs every *.test.js in this folder, each in its own process so one
   suite's environment cannot leak into the next.
 *
 *   node test/run.js
 *
 * No keys and no network: Google, Firestore and Resend are all replaced by
 * local stand-ins, so this is safe to run anywhere.
 */
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const files = fs.readdirSync(__dirname).filter(f => f.endsWith('.test.js')).sort();
let failed = 0;

for (const f of files) {
  console.log('\n=== ' + f + ' ' + '='.repeat(Math.max(0, 60 - f.length)));
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], { stdio: 'inherit' });
  if (r.status !== 0) failed++;
}

console.log('\n' + (failed
  ? `${failed} of ${files.length} suite${files.length === 1 ? '' : 's'} failed`
  : `all ${files.length} suites passed`));
process.exit(failed ? 1 : 0);

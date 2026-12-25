// Stands in for host-admin.mjs in backup-dump.test.ts: says what it was given, or does what FAKE says.
import { writeFileSync } from 'node:fs';

const mode = process.argv[2];
let text = '';
for await (const chunk of process.stdin) text += chunk;
const request = JSON.parse(text);
if (mode === 'record') {
  const variables = Object.keys(process.env);
  writeFileSync(process.argv[3], JSON.stringify({
    request,
    cwd: process.cwd(),
    path: process.env.PATH,
    pathVariables: variables.filter((name) => name.toUpperCase() === 'PATH'),
    node: variables.filter((name) => name.startsWith('NODE_') || name.startsWith('PG')),
  }));
  console.log(JSON.stringify({ ok: true }));
} else if (mode === 'hang') setTimeout(() => {}, 60_000);
else if (mode === 'silent') process.exitCode = 1;
else console.log(JSON.stringify({ ok: false, error: { code: mode } }));

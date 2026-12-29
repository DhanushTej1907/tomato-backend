// `npm run smoke -- <base_url>`: a short check that a running server works end to end.
//
//   npm run smoke                                        # http://localhost:3000
//   npm run smoke -- https://example.onrender.com        # the live site
//
// Prints PASS or FAIL per check and exits with code 1 if anything failed. The checks are in
// scripts/smoke-checks.ts. If the server has an EVAL_KEY, put the same one in .env.
import { runSmokeChecks } from './smoke-checks.js';

const baseUrl = process.argv[2] ?? 'http://localhost:3000';

try {
  new URL(baseUrl);
} catch {
  console.error(`Not a URL: ${baseUrl}\nUsage: npm run smoke -- https://example.onrender.com`);
  process.exit(1);
}

// The same rule as in src/config.ts. Checked here because fetch() would print a value that cannot
// be sent as a header in its error message.
const evalKey = process.env.EVAL_KEY || undefined;
if (evalKey && !/^[\x21-\x7e]{16,200}$/.test(evalKey)) {
  console.error('EVAL_KEY must be 16 to 200 characters, without spaces');
  process.exit(1);
}

console.log(`RiderFlow smoke test against ${baseUrl} (the first request can take a minute if the server is asleep)\n`);

const results = await runSmokeChecks(baseUrl, evalKey);
for (const result of results) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}: ${result.detail}`);
}

const failed = results.filter((result) => !result.ok).length;
console.log(failed === 0 ? `\nAll ${results.length} checks passed.` : `\n${failed} of ${results.length} checks failed.`);
process.exit(failed === 0 ? 0 : 1);

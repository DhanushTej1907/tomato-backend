// `npm run smoke -- <base_url>`: a short check that a running server works end to end.
//
//   npm run smoke                                        # http://localhost:3000
//   npm run smoke -- https://example.onrender.com        # the live site
//
// Prints PASS or FAIL per check and exits with code 1 if anything failed. The checks are in
// scripts/smoke-checks.ts.
import { runSmokeChecks } from './smoke-checks.js';

const baseUrl = process.argv[2] ?? 'http://localhost:3000';

try {
  new URL(baseUrl);
} catch {
  console.error(`Not a URL: ${baseUrl}\nUsage: npm run smoke -- https://example.onrender.com`);
  process.exit(1);
}

console.log(`Smoke test against ${baseUrl} (the first request can take a minute if the server is asleep)\n`);

const results = await runSmokeChecks(baseUrl);
for (const result of results) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}: ${result.detail}`);
}

const failed = results.filter((result) => !result.ok).length;
console.log(failed === 0 ? `\nAll ${results.length} checks passed.` : `\n${failed} of ${results.length} checks failed.`);
process.exit(failed === 0 ? 0 : 1);

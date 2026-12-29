// `npm run screenshots -- <folder>`: pictures of the first page in three sizes, plus the page
// without 3D and with reduced motion. The site must be running (npm run dev).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { goToStory, LAPTOP, openEdge, PHONE, SITE, SMALL_PHONE, waitFor3D } from './browser.ts';

const folder = process.argv.slice(2).find((arg) => !arg.startsWith('http')) ?? 'screenshots';
mkdirSync(folder, { recursive: true });

const STORY = [0, 1.15, 2.15, 3.15, 4.15];

async function pictures(page: Page, name: string, with3D: boolean): Promise<void> {
  page.on('console', (message) => ['error', 'warning'].includes(message.type()) && console.log(`${name} ${message.type()}: ${message.text()}`));
  page.on('pageerror', (error) => console.log(`${name} page error: ${error.message}`));
  await page.goto(SITE);
  if (with3D) await waitFor3D(page);
  for (const [step, position] of STORY.entries()) {
    await goToStory(page, position, with3D ? 1800 : 300);
    await page.screenshot({ path: join(folder, `${name}-${step}.jpg`), quality: 82, type: 'jpeg' });
  }
  await page.evaluate(() => document.getElementById('under-the-hood')!.scrollIntoView({ behavior: 'instant' }));
  for (let step = 5; step < 8; step++) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(folder, `${name}-${step}.jpg`), quality: 82, type: 'jpeg' });
    await page.evaluate(() => window.scrollBy({ top: window.innerHeight * 0.85, behavior: 'instant' }));
  }
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (sideways > 0) console.log(`${name}: the page is ${sideways} px too wide`);
}

const [withGpu, withoutGpu] = await Promise.all([openEdge(), openEdge({ gpu: false })]);
await Promise.all([
  withGpu.newPage({ viewport: LAPTOP }).then((page) => pictures(page, 'laptop', true)),
  withGpu.newPage({ viewport: PHONE, deviceScaleFactor: 2, hasTouch: true }).then((page) => pictures(page, 'phone', true)),
  withGpu.newPage({ viewport: SMALL_PHONE, deviceScaleFactor: 2, hasTouch: true }).then((page) => pictures(page, 'small', true)),
  withGpu.newPage({ viewport: LAPTOP, reducedMotion: 'reduce' }).then((page) => pictures(page, 'reduced', false)),
  withoutGpu.newPage({ viewport: PHONE }).then((page) => pictures(page, 'no3d', false)),
]);
await Promise.all([withGpu.close(), withoutGpu.close()]);
console.log(`Saved in ${folder}`);

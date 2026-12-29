// `npm run fps`: scrolls through the story and measures how smoothly it runs, in a real window.
// Close other programs first. Measure the release build: npm run build, then npm run preview.
import { chromium, type Page } from 'playwright-core';
import { goToStory, LAPTOP, PHONE, waitFor3D } from './browser.ts';

const SITE = process.argv.find((arg) => arg.startsWith('http')) ?? 'http://localhost:4173';
const browser = await chromium.launch({ channel: 'msedge', headless: false, args: ['--window-size=1480,1040'] });

/** Counts pictures for some seconds. With `scroll`, it also moves through the whole story. */
function measure(page: Page, seconds: number, scroll: boolean) {
  return page.evaluate(
    ({ seconds, scroll }) =>
      new Promise<{ fps: number; slowest5: number; over33: number }>((resolve) => {
        const times: number[] = [];
        const start = performance.now();
        let last = start;
        requestAnimationFrame(function step(now) {
          times.push(now - last);
          last = now;
          const done = (now - start) / 1000 / seconds;
          if (scroll) window.scrollTo({ top: done * 4.3 * 1.5 * window.innerHeight, behavior: 'instant' });
          if (done < 1) return void requestAnimationFrame(step);
          const frames = times.slice(1).sort((a, b) => a - b);
          resolve({
            fps: Math.round((frames.length / (now - start)) * 1000),
            slowest5: Math.round(frames[Math.floor(frames.length * 0.95)]!),
            over33: frames.filter((time) => time > 34).length,
          });
        });
      }),
    { seconds, scroll },
  );
}

async function run(name: string, page: Page, slowdown: number): Promise<void> {
  // Count every draw command, to prove that drawing really stops.
  await page.addInitScript(() => {
    const counter = window as unknown as { draws: number };
    counter.draws = 0;
    for (const method of ['drawElements', 'drawArrays', 'drawElementsInstanced'] as const) {
      const original = WebGL2RenderingContext.prototype[method] as (...args: unknown[]) => void;
      (WebGL2RenderingContext.prototype as unknown as Record<string, unknown>)[method] = function (this: unknown, ...args: unknown[]) {
        counter.draws++;
        return original.apply(this, args);
      };
    }
  });
  if (slowdown > 1) {
    const devtools = await page.context().newCDPSession(page);
    await devtools.send('Emulation.setCPUThrottlingRate', { rate: slowdown });
  }
  page.on('request', (request) => request.isNavigationRequest() && console.log(`${name}: page load ${request.url()}`));
  await page.goto(SITE);
  await waitFor3D(page);
  await page.waitForTimeout(1500);
  const report = (what: string, r: Awaited<ReturnType<typeof measure>>) =>
    console.log(`${name}, ${what}: ${r.fps} fps, 95 % of frames within ${r.slowest5} ms, ${r.over33} frames over 34 ms`);
  report('hero', await measure(page, 5, false));
  report('scrolling the story', await measure(page, 12, true));

  const draws = async () => {
    const count = () => page.evaluate(() => (window as unknown as { draws: number }).draws);
    const before = await count();
    await page.waitForTimeout(1000);
    return (await count()) - before;
  };
  const onScreen = await draws();
  await goToStory(page, 6.5, 500);
  console.log(`${name}, draw commands per second: ${onScreen} on screen, ${await draws()} after scrolling past`);
  await page.close();
}

console.log(`Edge ${browser.version()}`);
// One after the other: together they would slow each other down.
const only = process.argv[2]; // `laptop` or `phone` measures one of them
if (only !== 'phone') await run('laptop 1440x900', await browser.newPage({ viewport: LAPTOP }), 1);
if (only !== 'laptop') await run('phone size, processor slowed 4x', await browser.newPage({ viewport: PHONE, deviceScaleFactor: 2, hasTouch: true }), 4);
await browser.close();

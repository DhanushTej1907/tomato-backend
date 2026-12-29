// `npm run stills`: photographs our own 3D city for visitors without 3D. Run it after changing
// the colours or the models. The site must be running (npm run dev).
import { writeFileSync } from 'node:fs';
import type { Browser, Page } from 'playwright-core';
import { goToStory, LAPTOP, openEdge, PHONE, SITE, waitFor3D } from './browser.ts';

const folder = new URL('../public/stills/', import.meta.url);

/** Turns a PNG into a much smaller WebP, in the browser. With `crop`, empty edges are cut off. */
async function saveWebp(page: Page, png: Buffer, name: string, width: number, crop = false): Promise<void> {
  const webp = await page.evaluate(
    async ({ source, width, crop }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${source}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d', { willReadFrequently: true })!;
      let [left, top, right, bottom] = [0, 0, image.width, image.height];
      if (crop) {
        canvas.width = image.width;
        canvas.height = image.height;
        context.drawImage(image, 0, 0);
        const pixels = context.getImageData(0, 0, image.width, image.height);
        const { data } = pixels;
        [left, top, right, bottom] = [image.width, image.height, 0, 0];
        for (let i = 3; i < data.length; i += 4) {
          if (data[i]! < 130) {
            data[i] = 0; // remove the soft shadow, or its box would show on the orange background
            continue;
          }
          const x = ((i - 3) / 4) % image.width;
          const y = Math.floor((i - 3) / 4 / image.width);
          left = Math.min(left, x);
          right = Math.max(right, x);
          top = Math.min(top, y);
          bottom = Math.max(bottom, y);
        }
        context.putImageData(pixels, 0, 0);
      }
      // The cleaned picture, before the canvas gets its final size (which empties it)
      const picture = crop ? await createImageBitmap(canvas) : image;
      canvas.width = width;
      canvas.height = Math.round((width * (bottom - top)) / (right - left));
      context.drawImage(picture, left, top, right - left, bottom - top, 0, 0, canvas.width, canvas.height);
      return { data: canvas.toDataURL('image/webp', 0.82).split(',')[1]!, height: canvas.height };
    },
    { source: png.toString('base64'), width, crop },
  );
  const bytes = Buffer.from(webp.data, 'base64');
  writeFileSync(new URL(`${name}.webp`, folder), bytes);
  console.log(`${name}.webp  ${width}x${webp.height}  ${Math.round(bytes.length / 1024)} KB`);
}

async function photograph(browser: Browser, name: 'laptop' | 'phone'): Promise<void> {
  const viewport = name === 'laptop' ? LAPTOP : PHONE;
  const page = await browser.newPage({ viewport, deviceScaleFactor: name === 'laptop' ? 1.5 : 2 });
  await page.goto(SITE);
  await waitFor3D(page);
  // Only the canvas, on a see-through background: the page's own colour then shows behind it.
  await page.addStyleTag({
    content: `html, body { background: transparent !important }
      body * { visibility: hidden } canvas { visibility: visible !important }`,
  });
  for (const [step, position] of [0, 1.15, 2.15, 3.15, 4.15].entries()) {
    await goToStory(page, position, 2000);
    const png = await page.screenshot({ omitBackground: true });
    await saveWebp(page, png, `${name}-${step}`, name === 'laptop' ? 1440 : 780);
    if (name === 'laptop' && step === 0) await saveWebp(page, png, 'island', 1200, true);
  }
}

const browser = await openEdge();
await Promise.all([photograph(browser, 'laptop'), photograph(browser, 'phone')]);
await browser.close();

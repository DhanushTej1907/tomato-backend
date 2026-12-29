// Shared by the three scripts: opens the Edge that Windows already has, without a window.
import { chromium, type Browser, type Page } from 'playwright-core';

export const SITE = process.argv.find((arg) => arg.startsWith('http')) ?? 'http://localhost:5173';

export const LAPTOP = { width: 1440, height: 900 };
export const PHONE = { width: 390, height: 844 };
export const SMALL_PHONE = { width: 360, height: 740 };

export function openEdge(options: { gpu: boolean } = { gpu: true }): Promise<Browser> {
  return chromium.launch({
    channel: 'msedge',
    args: options.gpu ? ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] : ['--disable-gpu', '--disable-3d-apis'],
  });
}

/** Scrolls to a story position (0 hero, 1 Order, 2 Cook, ...) and lets the camera arrive. */
export async function goToStory(page: Page, position: number, waitMs = 1800): Promise<void> {
  await page.evaluate((p) => window.scrollTo({ top: p * 1.5 * window.innerHeight, behavior: 'instant' }), position);
  await page.waitForTimeout(waitMs);
}

/** Waits until the 3D has replaced the still picture. */
export async function waitFor3D(page: Page): Promise<void> {
  await page.waitForSelector('canvas', { timeout: 20_000 });
  await page.waitForFunction(() => document.querySelector('canvas')?.closest('.opacity-100'), null, { timeout: 20_000 });
  await page.waitForTimeout(900);
}

import { strict as assert } from 'node:assert';

import { chromium } from 'playwright';
import { preview } from 'vite';

const server = await preview({
  preview: { host: '127.0.0.1', port: 0 },
  logLevel: 'error',
});
const address = server.httpServer.address();
assert(address && typeof address !== 'string');
const base = `http://127.0.0.1:${address.port}`;
const guideUrl = 'https://docs.klex.bot/guides/software-engineer';

try {
  const browser = await chromium.launch({ headless: true });
  try {
    for (const width of [320, 1440]) {
      for (const javaScriptEnabled of [false, true]) {
        const context = await browser.newContext({
          viewport: { width, height: 900 },
          javaScriptEnabled,
          reducedMotion: 'reduce',
          locale: 'en-US',
        });
        try {
          await context.route('https://**/*', (route) =>
            route.request().url() === guideUrl
              ? route.fulfill({ status: 200, body: 'Guide destination' })
              : route.abort(),
          );
          const page = await context.newPage();
          await page.goto(base, { waitUntil: 'networkidle' });
          const guide = page.getByRole('link', {
            name: 'Read the Software Engineer guide',
          });
          if (javaScriptEnabled) {
            assert.equal(
              await guide.count(),
              0,
              'inactive guide must be hidden from the accessibility tree',
            );
            const control =
              width <= 1024
                ? page.locator('.new-workflow-mobile-steps [data-step="1"]')
                : page.locator('.new-workflow-step-button[data-step="1"]');
            await control.click();
          }
          assert.equal(
            await guide.count(),
            1,
            `${width}px JS=${javaScriptEnabled}: guide must be accessible`,
          );
          assert.equal(await guide.getAttribute('href'), guideUrl);
          // Use Tab rather than direct focus to check keyboard reachability.
          await page.evaluate(() => document.activeElement?.blur());
          let reached = false;
          for (let i = 0; i < 120; i++) {
            await page.keyboard.press('Tab');
            if (
              await guide.evaluate(
                (element) => element === document.activeElement,
              )
            ) {
              reached = true;
              break;
            }
          }
          assert(
            reached,
            `${width}px JS=${javaScriptEnabled}: guide must be keyboard reachable`,
          );
          await Promise.all([
            page.waitForURL(guideUrl),
            page.keyboard.press('Enter'),
          ]);
          await page.goBack({ waitUntil: 'networkidle' });
          if (javaScriptEnabled) {
            await (width <= 1024
              ? page.locator('.new-workflow-mobile-steps [data-step="1"]')
              : page.locator('.new-workflow-step-button[data-step="1"]')
            ).click();
            const first =
              width <= 1024
                ? page.locator('.new-workflow-mobile-steps [data-step="0"]')
                : page.locator('.new-workflow-step-button[data-step="0"]');
            await first.click();
            assert.equal(
              await guide.count(),
              0,
              'guide must be hidden after leaving its step',
            );
            const hidden = page.locator('.new-workflow-guide');
            assert(
              await hidden.evaluate((element) =>
                Boolean(element.closest('[inert]')),
              ),
            );
            await (width <= 1024
              ? page.locator('.new-workflow-mobile-steps [data-step="1"]')
              : page.locator('.new-workflow-step-button[data-step="1"]')
            ).click();
          }
          await Promise.all([page.waitForURL(guideUrl), guide.click()]);
          console.log(
            `Passed: ${width}px, JavaScript ${javaScriptEnabled ? 'on' : 'off'}`,
          );
        } finally {
          await context.unrouteAll({ behavior: 'wait' });
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
} finally {
  await new Promise((resolve, reject) =>
    server.httpServer.close((error) => (error ? reject(error) : resolve())),
  );
}

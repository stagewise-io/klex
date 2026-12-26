import { strict as assert } from 'node:assert';

import { chromium, firefox } from 'playwright';
import { preview } from 'vite';

const server = await preview({
  preview: { host: '127.0.0.1', port: 0 },
  logLevel: 'error',
});
const address = server.httpServer.address();
assert(address && typeof address !== 'string');
const base = `http://127.0.0.1:${address.port}`;

try {
  for (const [name, engine] of Object.entries({ chromium, firefox })) {
    const browser = await engine.launch({ headless: true });
    try {
      for (const width of [320, 1440]) {
        for (const { forcedColors, colorScheme } of [
          { forcedColors: 'active', colorScheme: 'light' },
          { forcedColors: 'active', colorScheme: 'dark' },
          { forcedColors: 'none', colorScheme: 'light' },
        ]) {
          const context = await browser.newContext({
            viewport: { width, height: 900 },
            forcedColors,
            colorScheme,
            reducedMotion: 'reduce',
            locale: 'en-US',
          });
          try {
            await context.route('https://**/*', (route) => route.abort());
            const page = await context.newPage();
            for (const { path, selector } of [
              { path: '/', selector: '.new-header a[data-slot="button"]' },
              { path: '/support', selector: 'a.support-email' },
            ]) {
              await page.goto(`${base}${path}`, { waitUntil: 'networkidle' });
              await page.evaluate(() => document.fonts.ready);
              const target = page.locator(selector);
              assert.equal(
                await target.count(),
                1,
                `${path}: expected one target`,
              );
              let reached = false;
              for (let tab = 0; tab < 50; tab++) {
                await page.keyboard.press('Tab');
                if (
                  await target.evaluate((el) => el === document.activeElement)
                ) {
                  reached = true;
                  break;
                }
              }
              assert(
                reached,
                `${name} ${width} ${path}: keyboard did not reach target`,
              );
              const style = await target.evaluate((el) => {
                const s = getComputedStyle(el);
                const probe = document.createElement('span');
                probe.style.color = 'CanvasText';
                el.append(probe);
                const canvasText = getComputedStyle(probe).color;
                probe.remove();
                return {
                  canvasText,
                  focusVisible: el.matches(':focus-visible'),
                  outlineStyle: s.outlineStyle,
                  outlineWidth: s.outlineWidth,
                  outlineColor: s.outlineColor,
                  outlineOffset: s.outlineOffset,
                };
              });
              assert(
                style.focusVisible,
                `${name} ${width} ${path}: no focus-visible`,
              );
              if (forcedColors === 'active') {
                assert.equal(style.outlineStyle, 'solid');
                assert.equal(style.outlineColor, style.canvasText);
                assert.equal(style.outlineWidth, '2px');
                assert.equal(style.outlineOffset, '3px');
              }
              if (process.env.FOCUS_SCREENSHOTS) {
                const pageName = path === '/' ? 'home' : 'support';
                await page.screenshot({
                  path: `${process.env.FOCUS_SCREENSHOTS}/${name}-${width}-${forcedColors}-${colorScheme}-${pageName}.png`,
                });
              }
              console.log(
                JSON.stringify({
                  name,
                  width,
                  forcedColors,
                  colorScheme,
                  path,
                  ...style,
                }),
              );
            }
          } finally {
            await context.close();
          }
        }
      }
    } finally {
      await browser.close();
    }
  }
} finally {
  await new Promise((resolve, reject) =>
    server.httpServer.close((error) => (error ? reject(error) : resolve())),
  );
}

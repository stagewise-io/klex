import { chromium } from 'playwright';
import { preview } from 'vite';
const server = await preview({
  preview: { host: '127.0.0.1', port: 0 },
  logLevel: 'error',
});
const base = `http://127.0.0.1:${server.httpServer.address().port}`;
const browser = await chromium.launch();
for (const width of [1440])
  for (const locale of ['en']) {
    const ctx = await browser.newContext({
      locale: 'de-DE',
      viewport: { width, height: 900 },
      reducedMotion: 'reduce',
    });
    await ctx.route('https://**/*', (r) => r.abort());
    await ctx.addCookies([{ name: 'klex-language', value: locale, url: base }]);
    const p = await ctx.newPage();
    const errs = [];
    p.on('pageerror', (e) => errs.push(e.message.slice(0, 3000)));
    p.on('console', (m) => {
      if (m.type() === 'error')
        errs.push('console: ' + m.text().slice(0, 3000));
    });
    await p.goto(base, { waitUntil: 'networkidle' });
    await p.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 500) {
        scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 150));
      }
    });
    await p.waitForTimeout(800);
    console.log(
      width,
      locale,
      await p.evaluate(() => document.documentElement.lang),
      errs,
    );
    await ctx.close();
  }
await browser.close();
server.httpServer.close();

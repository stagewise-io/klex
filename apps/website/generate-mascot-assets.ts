import { createHash } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';
import { createServer } from 'vite';

import { mascotAssetInputHash } from './mascot-asset-inputs.ts';
import type { BotLook } from './src/new/bot-looks.ts';

interface MascotAsset {
  src: string;
  source: Buffer | string;
  contentType: string;
}

// Explicit code generation only; normal development, tests and builds read committed assets.
async function renderAssets(): Promise<Record<string, MascotAsset>> {
  const server = await createServer({
    configFile: false,
    // Keep the renderer's optimizer from replacing the website dev cache.
    cacheDir: 'node_modules/.vite-mascot-renderer',
    root: fileURLToPath(new URL('.', import.meta.url)),
    appType: 'custom',
    server: { host: '127.0.0.1', port: 0, hmr: false, ws: false, watch: null },
    optimizeDeps: {
      noDiscovery: true,
      include: [
        'react',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'react-dom/server',
        'gsap',
        'motion/react',
      ],
    },
    ssr: { noExternal: ['@klex/mascot', '@stagewise/ui'] },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await server.listen();
    const { renderStaticMascots } = await server.ssrLoadModule(
      '/src/new/static-mascot/artwork.tsx',
    );
    const { staticMascotLooks } = await server.ssrLoadModule(
      '/src/new/bot-looks.ts',
    );
    const result: Record<string, MascotAsset> = {};
    const add = (
      name: string,
      source: Buffer | string,
      extension: string,
      contentType: string,
    ) => {
      const hash = createHash('sha256')
        .update(source)
        .digest('hex')
        .slice(0, 16);
      result[name] = {
        src: `/assets/mascot-static-${hash}.${extension}`,
        source,
        contentType,
      };
    };
    for (const [name, markup] of Object.entries(
      renderStaticMascots() as Record<string, string>,
    )) {
      const match = markup.match(/<svg\b[\s\S]*?<\/svg>/);
      if (!match) throw new Error(`No SVG for icon ${name}`);
      add(
        name,
        match[0]
          .replace(/\sxmlns="[^"]*"/g, '')
          .replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ')
          .replace(
            /(<svg[^>]*>)([\s\S]*)(<\/svg>)/,
            `$1<title>${name}</title><g id="artwork">$2</g>$3`,
          ),
        'svg',
        'image/svg+xml',
      );
    }
    server.middlewares.use('/__mascot-render', (_request, response) => {
      response.setHeader('Content-Type', 'text/html');
      response.end('<!doctype html><html><body></body></html>');
    });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const origin = server.resolvedUrls?.local[0];
    if (!origin) throw new Error('Mascot rendering server did not start');
    await page.goto(`${origin}__mascot-render`);
    for (const [name, look] of Object.entries(
      staticMascotLooks as Record<string, BotLook>,
    )) {
      const data = await page.evaluate(async (look) => {
        // Vite compiles the package source; no renderer ships with static avatars.
        const modulePath = '/node_modules/@klex/mascot/src/inflate/still.ts';
        const { renderInflatedKlex } = await import(
          /* @vite-ignore */ modulePath
        );
        const canvas = await renderInflatedKlex({ ...look, size: 320 });
        if (!canvas)
          throw new Error('WebGL2 is required to generate 3D mascot images');
        return canvas.toDataURL('image/png').split(',')[1];
      }, look);
      add(name, Buffer.from(data, 'base64'), 'png', 'image/png');
    }
    return result;
  } finally {
    await browser?.close();
    await server.close();
  }
}

async function generateAssets() {
  const assets = await renderAssets();
  const directory = new URL('./public/mascot-static/', import.meta.url);
  await mkdir(directory, { recursive: true });
  const filenames = new Set<string>();
  const entries: Record<string, { src: string; hash: string }> = {};
  for (const [name, asset] of Object.entries(assets)) {
    const filename = asset.src.split('/').at(-1);
    if (!filename) throw new Error(`Missing filename for mascot ${name}`);
    filenames.add(filename);
    await writeFile(new URL(filename, directory), asset.source);
    entries[name] = {
      src: `/mascot-static/${filename}`,
      hash: createHash('sha256').update(asset.source).digest('hex'),
    };
  }
  await writeFile(
    new URL('./mascot-assets.json', import.meta.url),
    `${JSON.stringify({ inputHash: await mascotAssetInputHash(), entries }, null, 2)}\n`,
  );
  // Remove obsolete generated assets only after the new manifest is complete.
  for (const filename of await readdir(directory)) {
    if (
      !filenames.has(filename) &&
      /^mascot-static-[a-f0-9]+\.(png|svg)$/.test(filename)
    )
      await rm(new URL(filename, directory));
  }
}

await generateAssets();

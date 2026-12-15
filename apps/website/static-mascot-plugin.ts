import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';
import { createServer, type Plugin } from 'vite';

import type { BotLook } from './src/new/bot-looks.ts';

interface MascotAsset {
  src: string;
  source: Buffer | string;
  contentType: string;
}

// Locale prerenders share the same deterministic, build-only image generation.
let assets: Promise<Record<string, MascotAsset>> | undefined;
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
          .replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" '),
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

export function staticMascots(): Plugin {
  const loadAssets = () =>
    (assets ??= renderAssets().catch((error) => {
      assets = undefined;
      throw error;
    }));
  let building = false;
  return {
    name: 'klex-static-mascots',
    configResolved(config) {
      building = config.command === 'build';
    },
    resolveId(id) {
      if (id === 'virtual:klex-static-mascots') return '\0klex-static-mascots';
    },
    async load(id) {
      if (id !== '\0klex-static-mascots') return;
      const entries = await loadAssets();
      return `export default ${JSON.stringify(Object.fromEntries(Object.entries(entries).map(([name, asset]) => [name, { src: asset.src }])))};`;
    },
    handleHotUpdate({ file, server }) {
      const lookSources = [
        '/src/new/bot-looks.ts',
        '/src/shared/mascot-shapes.ts',
        '/src/mascot/presets.ts',
      ];
      if (!lookSources.some((source) => file.endsWith(source))) return;
      assets = undefined;
      const module = server.moduleGraph.getModuleById('\0klex-static-mascots');
      if (module) server.moduleGraph.invalidateModule(module);
      server.ws.send({ type: 'full-reload' });
      return [];
    },
    async buildStart() {
      if (!building) return;
      for (const asset of Object.values(await loadAssets()))
        this.emitFile({
          type: 'asset',
          fileName: asset.src.slice(1),
          source: asset.source,
        });
    },
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const path = request.url?.split('?')[0];
        if (!path?.startsWith('/assets/mascot-static-')) return next();
        try {
          const asset = Object.values(await loadAssets()).find(
            (asset) => asset.src === path,
          );
          if (!asset) return next();
          response.setHeader('Content-Type', asset.contentType);
          response.setHeader(
            'Cache-Control',
            'public, max-age=31536000, immutable',
          );
          response.end(request.method === 'HEAD' ? undefined : asset.source);
        } catch (error) {
          next(error as Error);
        }
      });
    },
  };
}

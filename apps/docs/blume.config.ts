import { defineConfig } from 'blume';
import { posthog } from 'blume/analytics';

const posthogKey = process.env.POSTHOG_KEY?.trim();
const posthogHost = process.env.POSTHOG_HOST?.trim();

export default defineConfig({
  title: 'Klex Docs',
  description: 'Documentation for Klex — one durable agent, many channels.',
  analytics:
    posthogKey && posthogHost
      ? [posthog({ key: posthogKey, host: posthogHost })]
      : [],
  theme: {
    // @stagewise/ui primary palette (hue 265, chroma scale 1)
    // light: primary-500 (peak chroma), dark: primary-400
    accent: {
      light: 'oklch(0.5455 0.25 265)',
      dark: 'oklch(0.62 0.23 265)',
    },
    // @stagewise/ui base palette (hue 85, chroma scale 1)
    // light: base-50, dark: base-950
    background: {
      light: 'oklch(0.992 0.001 85)',
      dark: 'oklch(0.161 0.0003 85)',
    },
    fonts: {
      body: 'geist',
      display: 'geist',
    },
  },
  logo: {
    image: {
      light: '/wordmark-light.svg',
      dark: '/wordmark-dark.svg',
      alt: 'Klex',
    },
    text: '',
  },
  // Canonical site URL — needed for sitemaps, OG images, RSS feeds, JSON-LD,
  // and all agent-discovery manifests to emit absolute URLs.
  // Static output (the default) — no server adapter needed.
  deployment: {
    site: 'https://docs.klex.bot',
  },
  navigation: {
    tabs: [
      { label: 'Guides', path: '/guides', href: '/guides' },
      {
        label: 'Technical Deep-Dive',
        path: '/technical',
        href: '/technical',
      },
    ],
    // English folders mirror the two tabs and their sidebar sections.
    sidebar: [
      {
        label: 'Guides',
        root: '/guides',
        items: [
          {
            label: 'Getting started',
            items: [
              '/guides',
              '/guides/getting-started/meet-your-chief-of-staff',
              '/guides/getting-started/quickstart',
              '/guides/getting-started/finding-work',
              '/guides/getting-started/why-bots-are-different',
            ],
          },
          {
            label: 'Working with bots',
            items: [
              '/guides/working-with-bots/just-ask-your-bot',
              '/guides/working-with-bots/stop-repeating-yourself',
              '/guides/working-with-bots/teaching-your-bot',
              '/guides/working-with-bots/giving-feedback',
              '/guides/working-with-bots/more-responsibilities',
              '/guides/working-with-bots/recurring-tasks',
            ],
          },
          {
            label: 'Growing with your bots',
            items: [
              '/guides/growing-with-bots/owning-responsibilities',
              '/guides/growing-with-bots/repeatable-results',
              '/guides/growing-with-bots/company-handbook',
              '/guides/growing-with-bots/brain-and-computers',
              '/guides/growing-with-bots/trust-critical-operations',
              '/guides/growing-with-bots/observability',
            ],
          },
          {
            label: 'Building your team',
            items: [
              '/guides/building-your-team/when-to-add-another-bot',
              '/guides/building-your-team/bot-templates',
              '/guides/building-your-team/bot-identities',
              '/guides/building-your-team/bot-collaboration',
              '/guides/building-your-team/parallelize',
            ],
          },
          {
            label: 'Get inspired',
            items: [
              '/guides/inspiration/it-security',
              '/guides/inspiration/marketing',
              '/guides/inspiration/software-engineer',
              '/guides/inspiration/sales-customer-success',
              '/guides/inspiration/operations',
            ],
          },
          {
            label: 'Understanding Klex',
            items: [
              '/guides/understanding-klex/how-bots-work',
              '/guides/understanding-klex/faq',
              '/guides/understanding-klex/memory',
              '/guides/understanding-klex/agent-skills',
              {
                label: 'Tools and integrations',
                items: [
                  '/guides/understanding-klex/tools-and-integrations/communication',
                  '/guides/understanding-klex/tools-and-integrations/multi-channel-chat',
                  '/guides/understanding-klex/tools-and-integrations/computers',
                ],
              },
              {
                label: 'Security and privacy',
                items: [
                  '/guides/understanding-klex/security-and-privacy/secure-bot-usage',
                  '/guides/understanding-klex/security-and-privacy/data-privacy',
                  '/guides/understanding-klex/security-and-privacy/prevent-information-theft',
                  '/guides/understanding-klex/security-and-privacy/support-bot-secrets',
                  '/guides/understanding-klex/security-and-privacy/limit-blast-radius',
                ],
              },
              {
                label: 'Organization and administration',
                items: [
                  '/guides/understanding-klex/organization-and-administration/cloud',
                  '/guides/understanding-klex/organization-and-administration/hosted-vs-local',
                  '/guides/understanding-klex/organization-and-administration/identity',
                  '/guides/understanding-klex/organization-and-administration/soul',
                  '/guides/understanding-klex/organization-and-administration/shared-messaging-boards',
                  '/guides/understanding-klex/organization-and-administration/control-and-limits',
                  '/guides/understanding-klex/organization-and-administration/migrate-from-another-agent',
                ],
              },
            ],
          },
        ],
      },
      {
        label: 'Technical Deep-Dive',
        root: '/technical',
        items: [
          {
            label: 'Architecture and internals',
            items: [
              '/technical',
              '/technical/concepts/models',
              '/technical/concepts/cognitive-architecture',
              '/technical/concepts/data-directory',
              '/technical/guides/interoperability',
            ],
          },
          {
            label: 'Deployment and maintenance',
            items: [
              '/technical/guides/standalone-setup',
              '/technical/reliability/updates',
              '/technical/cloud/self-hosting',
            ],
          },
        ],
      },
    ],
    featured: [
      {
        label: 'Klex Homepage',
        href: 'https://www.klex.bot',
        icon: 'home',
      },
    ],
  },
  // Keep published URLs working: pre-tab URLs in every locale, plus English
  // pages that moved again when the Bot tab was re-sectioned into concepts/
  // guides/reliability/faq. Locale placeholders use the current fallback paths.
  redirects: [
    // English: pre-tab URLs → current (re-sectioned) paths.
    { from: '/', to: '/guides' },
    // English-only moves. Translated source pages retain their existing paths.
    ...[
      ['/bot', '/guides'],
      ['/bot/quickstart', '/guides/getting-started/quickstart'],
      [
        '/guides/meet-your-chief-of-staff',
        '/guides/getting-started/meet-your-chief-of-staff',
      ],
      ['/guides/finding-work', '/guides/getting-started/finding-work'],
      [
        '/guides/why-bots-are-different',
        '/guides/getting-started/why-bots-are-different',
      ],
      ...[
        'just-ask-your-bot',
        'stop-repeating-yourself',
        'teaching-your-bot',
        'giving-feedback',
        'more-responsibilities',
      ].map((slug) => [`/guides/${slug}`, `/guides/working-with-bots/${slug}`]),
      [
        '/bot/guides/recurring-tasks',
        '/guides/working-with-bots/recurring-tasks',
      ],
      ...[
        'owning-responsibilities',
        'repeatable-results',
        'company-handbook',
        'trust-critical-operations',
      ].map((slug) => [`/guides/${slug}`, `/guides/growing-with-bots/${slug}`]),
      [
        '/bot/concepts/brain-and-computers',
        '/guides/growing-with-bots/brain-and-computers',
      ],
      ['/bot/guides/observability', '/guides/growing-with-bots/observability'],
      ...['bot-templates', 'bot-identities', 'bot-collaboration'].map(
        (slug) => [`/guides/${slug}`, `/guides/building-your-team/${slug}`],
      ),
      ['/bot/guides/parallelize', '/guides/building-your-team/parallelize'],
      ['/guides/software-engineer', '/guides/inspiration/software-engineer'],
      ...['how-bots-work', 'memory', 'agent-skills'].map((slug) => [
        `/bot/concepts/${slug}`,
        `/guides/understanding-klex/${slug}`,
      ]),
      ['/bot/faq', '/guides/understanding-klex/faq'],
      [
        '/bot/concepts/communication',
        '/guides/understanding-klex/tools-and-integrations/communication',
      ],
      ...['multi-channel-chat', 'computers'].map((slug) => [
        `/bot/guides/${slug}`,
        `/guides/understanding-klex/tools-and-integrations/${slug}`,
      ]),
      ...[
        'secure-bot-usage',
        'prevent-information-theft',
        'support-bot-secrets',
        'limit-blast-radius',
      ].map((slug) => [
        `/guides/${slug}`,
        `/guides/understanding-klex/security-and-privacy/${slug}`,
      ]),
      [
        '/cloud/data-privacy',
        '/guides/understanding-klex/security-and-privacy/data-privacy',
      ],
      [
        '/cloud',
        '/guides/understanding-klex/organization-and-administration/cloud',
      ],
      [
        '/cloud/hosted-vs-local',
        '/guides/understanding-klex/organization-and-administration/hosted-vs-local',
      ],
      ...['identity', 'soul'].map((slug) => [
        `/bot/concepts/${slug}`,
        `/guides/understanding-klex/organization-and-administration/${slug}`,
      ]),
      [
        '/guides/shared-messaging-boards',
        '/guides/understanding-klex/organization-and-administration/shared-messaging-boards',
      ],
      [
        '/bot/guides/control-and-limits',
        '/guides/understanding-klex/organization-and-administration/control-and-limits',
      ],
      [
        '/bot/migrate-from-another-agent',
        '/guides/understanding-klex/organization-and-administration/migrate-from-another-agent',
      ],
      ['/bot/concepts/mcp', '/technical'],
      ['/bot/concepts/models', '/technical/concepts/models'],
      [
        '/bot/concepts/cognitive-architecture',
        '/technical/concepts/cognitive-architecture',
      ],
      ['/bot/concepts/data-directory', '/technical/concepts/data-directory'],
      ['/bot/guides/interoperability', '/technical/guides/interoperability'],
      ['/bot/guides/standalone-setup', '/technical/guides/standalone-setup'],
      ['/bot/reliability/updates', '/technical/reliability/updates'],
      ['/cloud/self-hosting', '/technical/cloud/self-hosting'],
    ].map(([from, to]) => ({ from, to })),
    // Preserve the original template URL in every locale.
    ...[
      '',
      '/zh',
      '/ja',
      '/ko',
      '/de',
      '/fr',
      '/es',
      '/pt',
      '/hi',
      '/uk',
      '/ru',
      '/ar',
    ].map((locale) => ({
      from: `${locale}/templates/software-engineer`,
      to: locale
        ? `${locale}/guides/software-engineer`
        : '/guides/inspiration/software-engineer',
    })),
    // Use cases are being reworked; keep the old route usable in the meantime.
    { from: '/bot/use-cases', to: '/guides', status: 302 },
    { from: '/architecture', to: '/guides/understanding-klex/how-bots-work' },
    {
      from: '/concepts/soul',
      to: '/guides/understanding-klex/organization-and-administration/soul',
    },
    {
      from: '/concepts/god-messages',
      to: '/guides/understanding-klex/organization-and-administration/soul',
    },
    {
      from: '/bot/concepts/god-messages',
      to: '/guides/understanding-klex/organization-and-administration/soul',
    },
    { from: '/bot/reliability/availability', to: '/bot/reliability/updates' },
    { from: '/concepts/model-providers', to: '/bot/concepts/models' },
    { from: '/concepts/model-selection', to: '/bot/concepts/models' },
    { from: '/concepts/data-directory', to: '/bot/concepts/data-directory' },
    // English: first-sectioned URLs → re-sectioned paths.
    {
      from: '/bot/architecture',
      to: '/guides/understanding-klex/how-bots-work',
    },
    { from: '/bot/concepts/model-providers', to: '/bot/concepts/models' },
    { from: '/bot/concepts/model-selection', to: '/bot/concepts/models' },
    // Locale URLs: map renamed placeholders to their current fallback pages.
    ...[
      '/zh',
      '/ja',
      '/ko',
      '/de',
      '/fr',
      '/es',
      '/pt',
      '/hi',
      '/uk',
      '/ru',
      '/ar',
    ].flatMap((locale) => {
      const renamed = [
        ['/architecture', '/concepts/how-bots-work'],
        ['/concepts/model-providers', '/concepts/models'],
        ['/concepts/model-selection', '/concepts/models'],
      ];
      const unchanged = ['', '/concepts/soul', '/concepts/data-directory'];
      return [
        {
          from: `${locale}/bot/use-cases`,
          to: `${locale}/bot`,
          status: 302 as const,
        },
        {
          from: `${locale}/concepts/god-messages`,
          to: `${locale}/bot/concepts/soul`,
        },
        {
          from: `${locale}/bot/concepts/god-messages`,
          to: `${locale}/bot/concepts/soul`,
        },
        {
          from: `${locale}/bot/reliability/availability`,
          to: `${locale}/bot/reliability/updates`,
        },
        ...unchanged.map((path) => ({
          from: `${locale}${path}`,
          to: `${locale}/bot${path}`,
        })),
        ...renamed.flatMap(([oldPath, newPath]) => [
          { from: `${locale}${oldPath}`, to: `${locale}/bot${newPath}` },
          { from: `${locale}/bot${oldPath}`, to: `${locale}/bot${newPath}` },
        ]),
      ];
    }),
  ],
  // Discoverability: SEO + AEO. Most features are on by default, but
  // deployment.site must be set (done above) for absolute URLs to work.
  // Structured data (JSON-LD) feeds both search engines and AI answer engines.
  seo: {
    og: {
      enabled: true,
      logo: '/og-logo.svg',
      // og.fonts is intentionally omitted — when theme.fonts is explicitly
      // configured (above), Blume auto-derives both the font files and the
      // family mapping (display → headline, body → subtitle/footer) for
      // Satori. Passing og.fonts manually would load files but leave the
      // family mapping undefined, causing everything to render in one font.
      palette: {
        accent: '#2559FE',
        background: '#161515',
        foreground: '#FDFDFC',
        muted: '#a6a19f',
        border: '#323232',
      },
    },
    rss: { enabled: true },
    sitemap: true,
    robots: true,
    structuredData: true,
    software: {
      license: 'Apache-2.0',
      operatingSystem: 'Node.js',
      price: 0,
      sameAs: ['https://github.com/stagewise-io/klex'],
    },
    organization: {
      name: 'stagewise GmbH',
      url: 'https://stagewise.io',
      sameAs: ['https://github.com/stagewise-io', 'https://stagewise.io'],
    },
  },
  // i18n: 11 locales. English lives at the content root; other locales are
  // top-level directories under docs/ (dir parser). UI chrome auto-translates
  // via Blume's built-in packs. Arabic uses RTL text direction.
  i18n: {
    defaultLocale: 'en',
    fallbackLocale: 'en',
    hideDefaultLocalePrefix: true,
    parser: 'dir',
    locales: [
      { code: 'en', label: 'English' },
      { code: 'zh', label: '中文' },
      { code: 'ja', label: '日本語' },
      { code: 'ko', label: '한국어' },
      { code: 'de', label: 'Deutsch' },
      { code: 'fr', label: 'Français' },
      { code: 'es', label: 'Español' },
      { code: 'pt', label: 'Português' },
      { code: 'hi', label: 'हिन्दी' },
      { code: 'uk', label: 'Українська' },
      { code: 'ru', label: 'Русский' },
      { code: 'ar', label: 'العربية', dir: 'rtl' },
    ],
  },
  // AI-facing features: llms.txt manifest and the "Open in chat" page action.
  // MCP server is disabled — it requires server output which we don't use.
  agents: {
    llmsTxt: true,
    mcp: {
      enabled: false,
    },
  },
  ai: {
    openInChat: ['chatgpt', 'claude', 't3'],
  },
});

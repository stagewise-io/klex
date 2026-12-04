import './base.css';
import './navigation.css';

import { currentLocale, mountLanguage } from '@/i18n';

import { mountCloudStatus } from './cloud-status';
import { showDeferredSections } from './deferred-sections';
import { mountLogoMenus } from './logo-menu';
import { mountNearViewport } from './mount-near-viewport';
import { mountNavigation } from './navigation';
import { mountLanguageSelector } from './sections/footer/language';
import { mountHero } from './sections/hero';
import { createTelemetry } from './telemetry';

const telemetry = createTelemetry();
void telemetry.initialize();

const app = document.getElementById('app');
if (!app) throw new Error('The website root is missing.');
if (!app.hasChildNodes() || currentLocale() !== 'en')
  app.innerHTML = (await import('./page-markup')).pageMarkup;

// Prerendered sections need their styles before the islands load.
import.meta.glob('./sections/**/*.css', { eager: true });

const events = new AbortController();
const theme = matchMedia('(prefers-color-scheme: dark)');
theme.addEventListener(
  'change',
  ({ matches }) => document.documentElement.classList.toggle('dark', matches),
  { signal: events.signal },
);

const deferredIslands: Parameters<typeof mountNearViewport>[0] =
  showDeferredSections
    ? [
        [
          '.new-features',
          () =>
            import('./sections/features').then(
              (module) => module.mountFeatures,
            ),
        ],
        [
          '.new-trust',
          () =>
            import('./sections/trust/principles').then(
              (module) => module.mountTrust,
            ),
        ],
      ]
    : [];

const disposers = [
  mountLanguage(),
  mountLanguageSelector(),
  mountCloudStatus(),
  mountLogoMenus(app),
  mountNavigation(),
  mountHero(),
  mountNearViewport([
    [
      '.new-use-cases',
      () =>
        import('./sections/use-cases').then((module) => module.mountUseCases),
    ],
    [
      '.new-coworkers',
      () =>
        import('./sections/coworkers').then((module) => module.mountCoworkers),
    ],
    ...deferredIslands,
    [
      '.new-guides-faq',
      () =>
        import('./sections/guides-faq').then((module) => module.mountGuidesFaq),
    ],
  ]),
];

import.meta.hot?.dispose(() => {
  events.abort();
  for (const dispose of disposers) dispose();
});

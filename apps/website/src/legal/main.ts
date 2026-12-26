import { mountLanguage } from '@/i18n';
import { mountLogoMenus } from '@/new/logo-menu';
import { mountNavigation } from '@/new/navigation';
import { mountLanguageSelector } from '@/new/sections/footer/language';

const theme = matchMedia('(prefers-color-scheme: dark)');
const updateTheme = () =>
  document.documentElement.classList.toggle('dark', theme.matches);
updateTheme();
theme.addEventListener('change', updateTheme);

const changes = document.querySelector<HTMLElement>('[data-legal-changes]');
if (
  changes &&
  new URLSearchParams(location.search).get('showChanges') === 'true'
) {
  changes.hidden = false;
  changes.scrollIntoView({ block: 'start' });
}

// Keep wide-table regions keyboard reachable without JavaScript. When scripts
// are available, remove the extra tab stops at desktop widths.
const narrowTables = matchMedia('screen and (max-width: 767px)');
const updateTableTabStops = () => {
  document
    .querySelectorAll<HTMLElement>('.legal-table-scroll')
    .forEach((region) => {
      region.tabIndex = narrowTables.matches ? 0 : -1;
    });
};
updateTableTabStops();
narrowTables.addEventListener('change', updateTableTabStops);

const disposeLanguage = mountLanguage({ preserveEnglish: true });
const disposeLanguageSelector = mountLanguageSelector();
const disposeNavigation = mountNavigation();
const disposeLogos = mountLogoMenus(document.body);

import.meta.hot?.dispose(() => {
  theme.removeEventListener('change', updateTheme);
  narrowTables.removeEventListener('change', updateTableTabStops);
  disposeLanguage();
  disposeLanguageSelector();
  disposeLogos();
  disposeNavigation();
});

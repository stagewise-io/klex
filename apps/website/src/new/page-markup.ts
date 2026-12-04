import { showDeferredSections } from './deferred-sections';
import { headerMarkup } from './navigation';
import { coworkersMarkup } from './sections/coworkers';
import { ctaMarkup } from './sections/cta';
import { featuresMarkup } from './sections/features';
import { createFooterMarkup } from './sections/footer';
import { guidesFaqMarkup } from './sections/guides-faq';
import { heroMarkup } from './sections/hero';
import { potentialMarkup } from './sections/potential';
import { trustMarkup } from './sections/trust';
import { useCasesMarkup } from './sections/use-cases';

export const pageMarkup = `${headerMarkup}  <main id="main">
    ${heroMarkup}
    ${useCasesMarkup}
    ${coworkersMarkup}
    ${potentialMarkup}
    ${showDeferredSections ? `${featuresMarkup}${trustMarkup}${ctaMarkup}` : ''}
    ${guidesFaqMarkup}
  </main>
  ${createFooterMarkup({ showCta: false })}
`;

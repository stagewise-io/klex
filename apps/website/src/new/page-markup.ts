import { headerMarkup } from './navigation';
import { coworkersMarkup } from './sections/coworkers';
import { ctaMarkup } from './sections/cta';
import { featuresMarkup } from './sections/features';
import { createFooterMarkup } from './sections/footer';
import { guidesFaqMarkup } from './sections/guides-faq';
import { heroMarkup } from './sections/hero';
import { trustMarkup } from './sections/trust';
import { useCasesMarkup } from './sections/use-cases';

export const pageMarkup = `${headerMarkup}  <main id="main">
    ${heroMarkup}
    ${useCasesMarkup}
    ${coworkersMarkup}
    ${featuresMarkup}
    ${trustMarkup}
    ${ctaMarkup}
    ${guidesFaqMarkup}
  </main>
  ${createFooterMarkup({ showCta: false })}
`;

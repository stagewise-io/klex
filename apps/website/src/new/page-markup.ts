import { headerMarkup } from './navigation';
import { coworkersMarkup } from './sections/coworkers';
import { featuresMarkup } from './sections/features';
import { footerMarkup } from './sections/footer';
import { guidesFaqMarkup } from './sections/guides-faq';
import { heroMarkup } from './sections/hero';
import { trustMarkup } from './sections/trust';
import { useCasesMarkup } from './sections/use-cases';

export const pageMarkup = `${headerMarkup}  <main id="main">
    ${heroMarkup}
    ${useCasesMarkup}
    ${coworkersMarkup}
    ${trustMarkup}
    ${guidesFaqMarkup}
    ${featuresMarkup}
  </main>
  ${footerMarkup}
`;

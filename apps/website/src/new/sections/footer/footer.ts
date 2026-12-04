import { buttonVariants } from '@stagewise/ui';

import {
  createCtaMarkup as renderCta,
  createFooterMarkup as renderFooter,
} from './markup.ts';

export function createFooterMarkup({
  showCta = true,
}: {
  showCta?: boolean;
} = {}): string {
  return renderFooter({ showCta, buttonClass: buttonVariants({ size: 'lg' }) });
}

export const footerMarkup = createFooterMarkup();

export const ctaMarkup = renderCta(buttonVariants({ size: 'lg' }));

import { buttonVariants } from '@stagewise/ui';

export const supportMarkup = `
  <header class="support-header">
    <a class="new-brand" href="/" aria-label="Klex home">
      <img class="new-logo-light" src="/klex-logo-light.svg" alt="Klex" width="88" height="33" />
      <img class="new-logo-dark" src="/klex-logo-dark.svg" alt="Klex" width="88" height="33" />
    </a>
  </header>
  <main id="main" class="support-main">
    <div class="support-card">
      <p class="new-eyebrow">Support</p>
      <h1>How can we help?</h1>
      <p class="support-lead">Questions about Klex Cloud, your bots or the Klex Bots iOS app? Email us and we'll get back to you.</p>
      <a class="support-email ${buttonVariants({ size: 'lg' })}" data-slot="button" href="mailto:support@klex.bot">support@klex.bot</a>
      <ul class="support-links">
        <li><a href="https://docs.klex.bot">Documentation</a></li>
        <li><a href="https://status.klex.bot/">Klex Cloud status</a></li>
        <li><a href="/legal/privacy">Privacy Policy</a></li>
        <li><a href="/legal/terms">Terms of Service</a></li>
      </ul>
      <p class="support-legal">Privacy requests go to <a href="mailto:privacy@klex.bot">privacy@klex.bot</a>. Klex is operated by stagewise GmbH, Obernstraße 50, 33602 Bielefeld, Germany.</p>
    </div>
  </main>
`;

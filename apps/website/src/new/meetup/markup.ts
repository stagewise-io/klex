import { buttonVariants } from '@stagewise/ui';

const inputClass =
  'h-12 w-full min-w-0 rounded-full border border-input bg-transparent px-5 text-base transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:bg-input/30';

export const meetupMarkup = `
  <header class="meetup-header">
    <a class="new-brand" href="/" aria-label="Klex home">
      <img class="new-logo-light" src="/klex-logo-light.svg" alt="Klex" width="88" height="33" />
      <img class="new-logo-dark" src="/klex-logo-dark.svg" alt="Klex" width="88" height="33" />
    </a>
  </header>
  <main id="main" class="meetup-main">
    <div class="meetup-card" data-meetup-form-state="idle">
      <p class="new-eyebrow">Thanks for stopping by</p>
      <h1>Stay in the loop.</h1>
      <p class="meetup-lead">Leave your email and we'll keep you posted on Klex: AI teammates with their own computers and identities.</p>
      <form class="meetup-form" action="/api/meetup-signup" method="post" novalidate>
        <label class="sr-only" for="meetup-email">Email address</label>
        <input class="${inputClass}" id="meetup-email" name="email" type="email" inputmode="email" autocomplete="email" autocapitalize="off" spellcheck="false" placeholder="you@company.com" required />
        <div class="meetup-honeypot" aria-hidden="true">
          <label for="meetup-website">Website</label>
          <input id="meetup-website" name="website" type="text" tabindex="-1" autocomplete="off" />
        </div>
        <button class="meetup-submit ${buttonVariants({ size: 'lg' })}" data-slot="button" type="submit">Keep me posted</button>
        <p class="meetup-error" role="alert" hidden></p>
        <p class="meetup-error meetup-target" id="signup-error">Your signup could not be saved. Please try again.</p>
      </form>
      <div class="meetup-success meetup-target" id="signup-ok" role="status">
        <h2>You're on the list.</h2>
        <p>Thanks! We'll be in touch. Meanwhile, <a href="/">meet Klex</a>.</p>
      </div>
      <p class="meetup-legal">We only use your email to send Klex updates. Unsubscribe any time. <a href="/legal/privacy">Privacy policy</a></p>
    </div>
  </main>
`;

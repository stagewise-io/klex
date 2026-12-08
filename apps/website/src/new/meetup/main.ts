import '../base.css';
import '../navigation.css';
import './meetup.css';

import { createTelemetry } from '../telemetry';
import { meetupMarkup } from './markup';

const app = document.getElementById('app');
if (!app) throw new Error('The website root is missing.');
if (!app.hasChildNodes()) app.innerHTML = meetupMarkup;

void createTelemetry().initialize();

const card = app.querySelector<HTMLElement>('.meetup-card');
const form = app.querySelector<HTMLFormElement>('.meetup-form');
const email = form?.querySelector<HTMLInputElement>('input[name="email"]');
const submit = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
const error = form?.querySelector<HTMLElement>('.meetup-error');
const success = app.querySelector<HTMLElement>('.meetup-success');
if (!card || !form || !email || !submit || !error || !success)
  throw new Error('The meetup form is incomplete.');

const showError = (message: string) => {
  error.textContent = message;
  error.hidden = false;
  email.setAttribute('aria-invalid', 'true');
  email.focus();
};

const showSuccess = () => {
  card.dataset.meetupFormState = 'done';
  success.hidden = false;
};

const status = new URLSearchParams(location.search).get('signup');
if (status === 'ok') showSuccess();
else if (status === 'error')
  showError('Your signup could not be saved. Please try again.');

email.addEventListener('input', () => {
  error.hidden = true;
  email.removeAttribute('aria-invalid');
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!email.checkValidity()) {
    showError('Enter a valid email address.');
    return;
  }
  submit.disabled = true;
  submit.textContent = 'Sending…';
  try {
    const response = await fetch(form.action, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(Object.fromEntries(new FormData(form))),
    });
    if (response.ok) showSuccess();
    else {
      const problem = await response.json().catch(() => undefined);
      showError(
        problem?.detail ?? 'Your signup could not be saved. Please try again.',
      );
    }
  } catch {
    showError('No connection. Check your network and try again.');
  } finally {
    submit.disabled = false;
    submit.textContent = 'Keep me posted';
  }
});

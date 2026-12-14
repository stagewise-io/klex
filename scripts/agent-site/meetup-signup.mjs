const MAX_BODY_BYTES = 4096;
const REQUEST_TIMEOUT_MS = 5000;
// Pragmatic shape check; Attio performs its own validation.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const problem = (status, code, detail) => ({
  status,
  headers: {
    'Content-Type': 'application/problem+json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex',
  },
  body: JSON.stringify({
    type: 'about:blank',
    title: status === 400 ? 'Bad Request' : 'Service Unavailable',
    status,
    code,
    detail,
  }),
});

const ok = () => ({
  status: 200,
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex',
  },
  body: JSON.stringify({ ok: true }),
});

/** Adds a meetup email to Attio People, and optionally to an Attio list. */
class MeetupSignup {
  constructor(env, fetcher) {
    this.token = env.ATTIO_MEETUP_API_TOKEN?.trim() || undefined;
    this.list = env.ATTIO_MEETUP_LIST?.trim() || undefined;
    this.dryRun = env.MEETUP_SIGNUP_DRY_RUN === 'true';
    this.fetcher = fetcher;
  }

  async attio(path, method, body) {
    const response = await this.fetcher(`https://api.attio.com/v2/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'error',
    });
    if (!response.ok) {
      // Response bodies can echo personal data, so only the status is kept.
      await response.body?.cancel();
      throw new Error(`Attio request failed with HTTP ${response.status}`);
    }
    return response.json();
  }

  async findPerson(email) {
    const result = await this.attio('objects/people/records/query', 'POST', {
      filter: { email_addresses: email },
      limit: 1,
    });
    return result?.data?.[0]?.id?.record_id;
  }

  /** Never rewrites an existing person: asserting would replace their other emails. */
  async upsertPerson(email) {
    const existing = await this.findPerson(email);
    if (existing) return existing;
    try {
      const created = await this.attio('objects/people/records', 'POST', {
        data: { values: { email_addresses: [{ email_address: email }] } },
      });
      return created.data.id.record_id;
    } catch (error) {
      // A concurrent signup may have created the record first.
      const raced = await this.findPerson(email);
      if (raced) return raced;
      throw error;
    }
  }

  async parse(request, body) {
    const type = String(request.headers?.['content-type'] ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (type === 'application/json') return JSON.parse(body);
    if (type === 'application/x-www-form-urlencoded')
      return Object.fromEntries(new URLSearchParams(body));
    return undefined;
  }

  async response(request, body) {
    // Checked first so an invalid request can probe configuration without writing.
    if (!this.token && !this.dryRun)
      return problem(
        503,
        'SIGNUP_UNAVAILABLE',
        'Signups are not configured on this deployment.',
      );
    let fields;
    try {
      fields = await this.parse(request, body);
    } catch {
      fields = undefined;
    }
    if (!fields || typeof fields !== 'object')
      return problem(400, 'INVALID_BODY', 'Send a JSON or form body.');
    // Hidden honeypot field; real visitors leave it empty.
    if (typeof fields.website === 'string' && fields.website !== '')
      return ok();
    const email =
      typeof fields.email === 'string' ? fields.email.trim().toLowerCase() : '';
    if (email.length > 254 || !EMAIL.test(email))
      return problem(400, 'INVALID_EMAIL', 'Enter a valid email address.');
    if (this.dryRun) return ok();
    try {
      const record = await this.upsertPerson(email);
      if (this.list)
        await this.attio(
          `lists/${encodeURIComponent(this.list)}/entries`,
          'PUT',
          {
            data: {
              parent_record_id: record,
              parent_object: 'people',
              entry_values: {},
            },
          },
        );
      return ok();
    } catch (error) {
      console.error('Meetup signup failed:', error.message);
      return problem(
        503,
        'SIGNUP_FAILED',
        'Your signup could not be saved. Please try again.',
      );
    }
  }

  async handle(request, response) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const result = problem(
          400,
          'BODY_TOO_LARGE',
          'The request is too large.',
        );
        response.writeHead(result.status, result.headers);
        response.end(result.body);
        return;
      }
      chunks.push(chunk);
    }
    const result = await this.response(
      request,
      Buffer.concat(chunks).toString('utf8'),
    );
    const accept = String(request.headers?.accept ?? '');
    // Native form posts (no JavaScript yet) return to the page's result anchors.
    if (!accept.includes('application/json') && accept.includes('text/html')) {
      response.writeHead(303, {
        Location: `/meetup#signup-${result.status === 200 ? 'ok' : 'error'}`,
        'Cache-Control': 'no-store',
      });
      response.end();
      return;
    }
    response.writeHead(result.status, result.headers);
    response.end(result.body);
  }
}

export const createMeetupSignup = (env = process.env, fetcher = fetch) =>
  new MeetupSignup(env, fetcher);

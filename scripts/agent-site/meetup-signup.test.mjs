import { expect, it, vi } from 'vitest';

import { createMeetupSignup } from './meetup-signup.mjs';

const json = { headers: { 'content-type': 'application/json' } };
const env = {
  ATTIO_MEETUP_API_TOKEN: 'test-token',
  ATTIO_MEETUP_LIST: 'meetup',
};
const reply = (body) => ({ ok: true, json: async () => body });

it('creates a new person and adds them to the meetup list', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(reply({ data: [] }))
    .mockResolvedValueOnce(reply({ data: { id: { record_id: 'rec_1' } } }))
    .mockResolvedValueOnce(reply({ data: {} }));
  const result = await createMeetupSignup(env, fetcher).response(
    json,
    JSON.stringify({ email: ' Ada@Example.com ' }),
  );
  expect(result.status).toBe(200);
  expect(fetcher.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
    ['https://api.attio.com/v2/objects/people/records/query', 'POST'],
    ['https://api.attio.com/v2/objects/people/records', 'POST'],
    ['https://api.attio.com/v2/lists/meetup/entries', 'PUT'],
  ]);
  expect(JSON.parse(fetcher.mock.calls[1][1].body).data.values).toEqual({
    email_addresses: [{ email_address: 'ada@example.com' }],
  });
  expect(JSON.parse(fetcher.mock.calls[2][1].body).data).toMatchObject({
    parent_record_id: 'rec_1',
    parent_object: 'people',
  });
});

it('reuses an existing person without rewriting their emails', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(reply({ data: [{ id: { record_id: 'rec_2' } }] }))
    .mockResolvedValueOnce(reply({ data: {} }));
  const form = {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  };
  const result = await createMeetupSignup(env, fetcher).response(
    form,
    'email=ada%40example.com',
  );
  expect(result.status).toBe(200);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    'https://api.attio.com/v2/objects/people/records/query',
    'https://api.attio.com/v2/lists/meetup/entries',
  ]);
});

it('rejects invalid emails and ignores honeypot submissions without calling Attio', async () => {
  const fetcher = vi.fn();
  const signup = createMeetupSignup(env, fetcher);
  expect((await signup.response(json, '{"email":"nope"}')).status).toBe(400);
  expect(
    (await signup.response(json, '{"email":"a@b.co","website":"x"}')).status,
  ).toBe(200);
  expect(fetcher).not.toHaveBeenCalled();
});

it('reports unavailability when unconfigured or when Attio fails', async () => {
  const body = '{"email":"ada@example.com"}';
  const unconfigured = createMeetupSignup({}, vi.fn());
  expect((await unconfigured.response(json, body)).status).toBe(503);
  expect((await unconfigured.response(json, '{"email":"x"}')).status).toBe(503);
  const failing = vi.fn(async () => ({ ok: false, status: 403, body: null }));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(
    (await createMeetupSignup(env, failing).response(json, body)).status,
  ).toBe(503);
  expect(error.mock.calls.flat().join(' ')).not.toContain('ada@example.com');
  error.mockRestore();
});

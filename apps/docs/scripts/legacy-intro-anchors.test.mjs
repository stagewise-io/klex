import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('old Bot introduction fragments lead to relevant starting points', async () => {
  const source = await readFile(
    new URL('../docs/guides/index.mdx', import.meta.url),
    'utf8',
  );
  assert.match(
    source,
    /<a id="start-here"><\/a>\s+## Start with a conversation/,
  );
  assert.match(
    source,
    /<a id="choose-where-to-host"><\/a>\s+\[Compare hosting options\]\(\/guides\/understanding-klex\/organization-and-administration\/hosted-vs-local\)/,
  );
  assert.match(
    source,
    /<a id="review-and-control"><\/a>\s+\[Review bot activity\]\(\/guides\/growing-with-bots\/observability\)/,
  );
});

import { describe, expect, it } from 'vitest';

import {
  DESCRIPTION_CASES,
  descriptionCaseFile,
} from './skill-description.fixture';
import {
  isBlockSymbolDescription,
  isValidSkillName,
  parseSkill,
  readSkill,
  serializeSkill,
  validateSkill,
} from './skill-format';

describe('SKILL.md format', () => {
  it('round-trips quotes, colons, unicode, and markdown bodies', () => {
    const skill = {
      name: 'ask-before-contract-changes',
      description: 'Use when "core" contracts change: ask first — ünïcode ✓',
      body: '# Steps\n\n1. Ask.\n2. Wait for approval.\n\n---\nnot frontmatter',
    };
    const content = serializeSkill(skill);
    expect(
      content.startsWith('---\nname: "ask-before-contract-changes"\n'),
    ).toBe(true);
    expect(parseSkill(content)).toEqual(skill);
  });

  it('accepts plain and single-quoted values', () => {
    expect(
      parseSkill("---\nname: plain\ndescription: 'It''s plain'\n---\nBody"),
    ).toEqual({ name: 'plain', description: "It's plain", body: 'Body' });
    expect(parseSkill('---\nname: x\ndescription: just text\n---\n')).toEqual({
      name: 'x',
      description: 'just text',
      body: '',
    });
  });

  it.each([
    ['CRLF', (text: string) => text.replaceAll('\n', '\r\n')],
    ['BOM', (text: string) => `\uFEFF${text}`],
    [
      'BOM and CRLF',
      (text: string) => `\uFEFF${text.replaceAll('\n', '\r\n')}`,
    ],
  ])('reads files re-saved with %s', (_, resave) => {
    const skill = {
      name: 'deploy',
      description: 'Use when deploying',
      body: 'Ship.',
    };
    expect(parseSkill(resave(serializeSkill(skill)))).toEqual(skill);
  });

  it('rejects malformed files', () => {
    expect(parseSkill('no frontmatter')).toBeNull();
    expect(parseSkill('---\nname: x\n---\nbody')).toBeNull();
    expect(parseSkill('---\nname: x\ndescription: "broken\n---\nb')).toBeNull();
  });

  it.each(['\n', '\r', '\u0085', '\u2028', '\u2029'])(
    'rejects description line separator %j',
    (separator) => {
      expect(
        validateSkill({
          name: 'a',
          description: `before${separator}after`,
          body: 'b',
        }),
      ).toBe('multi-line description');
    },
  );

  it('validates names and lengths', () => {
    expect(isValidSkillName('a-b-1')).toBe(true);
    for (const name of ['A', 'a--b', '-a', 'a/b', '..', '', 'a'.repeat(65)]) {
      expect(isValidSkillName(name)).toBe(false);
    }
    const valid = { name: 'a', description: 'd', body: 'b' };
    expect(validateSkill(valid)).toBeNull();
    expect(validateSkill({ ...valid, description: 'x'.repeat(301) })).toMatch(
      /description/,
    );
    expect(validateSkill({ ...valid, description: 'a\nb' })).toMatch(
      /multi-line/,
    );
    expect(validateSkill({ ...valid, body: 'x'.repeat(4_001) })).toMatch(
      /body/,
    );
  });
});

describe('SKILL.md front matter is read as YAML', () => {
  it.each(DESCRIPTION_CASES.map((c) => [c.id, c] as const))(
    'reads %s',
    (_, c) => {
      const skill = parseSkill(descriptionCaseFile(c));
      expect({ name: skill?.name, description: skill?.description }).toEqual({
        name: c.id,
        description: c.description,
      });
    },
  );

  it.each([
    [
      'text starting with [',
      'description: [draft] Use for PDFs',
      '[draft] Use for PDFs',
    ],
    ['text that looks like a list', 'description: [draft]', '[draft]'],
    [
      'text starting with @',
      'description: @team PDF helper',
      '@team PDF helper',
    ],
    [
      'text starting with a backtick',
      'description: `pdf` helper for tables',
      '`pdf` helper for tables',
    ],
    [
      'text starting with *',
      'description: *Important* PDF helper',
      '*Important* PDF helper',
    ],
    ['text that is only *word*', 'description: *bold*', '*bold*'],
    ['an alias to nothing', 'description: *missing', '*missing'],
    ['yes', 'description: yes', 'yes'],
    ['123', 'description: 123', '123'],
    ['null', 'description: null', 'null'],
    [
      'a second colon on one line',
      'description: Use when: the user mentions PDFs.',
      'Use when: the user mentions PDFs.',
    ],
    [
      'the same key twice (last wins)',
      'description: first\ndescription: second',
      'second',
    ],
    ['a tab after the colon', 'description:\tTabbed text', 'Tabbed text'],
    ['double spaces', 'description: Use  for  PDFs', 'Use  for  PDFs'],
    [
      'a # after a space',
      'description: Fix #123 bugs in PDF exports',
      'Fix #123 bugs in PDF exports',
    ],
  ])('still reads %s the way it did before YAML', (_, front, want) => {
    const content = `---\nname: guard\n${front}\n---\n\nBody.\n`;
    expect(parseSkill(content)?.description).toBe(want);
  });

  it('keeps names like true and 123 as text', () => {
    for (const name of ['true', '123', 'null-skill']) {
      const skill = {
        name,
        description: 'Use when "core" changes: ask',
        body: 'Body.',
      };
      expect(parseSkill(serializeSkill(skill))).toEqual(skill);
    }
  });

  it.each([
    ['plain', 'name: pdf-tools', 'pdf-tools'],
    ['plain with spaces after it', 'name: pdf-tools   ', 'pdf-tools'],
    ['double-quoted', 'name: "pdf-tools"', 'pdf-tools'],
    ['single-quoted', "name: 'pdf-tools'", 'pdf-tools'],
    ['quoted with spaces inside', 'name: " pdf-tools "', ' pdf-tools '],
    ['quoted with a space at the end', 'name: "pdf-tools "', 'pdf-tools '],
    ['quoted with a tab inside', 'name: "pdf-tools\\t"', 'pdf-tools\t'],
    [
      'plain with a # after a space',
      'name: pdf-tools # team',
      'pdf-tools # team',
    ],
    ['plain with an anchor', 'name: &n pdf-tools', '&n pdf-tools'],
    ['only *word*', 'name: *pdf*', '*pdf*'],
    ['a > block', 'name: >\n  pdf-tools', 'pdf-tools'],
    ['a | block', 'name: |\n  pdf-tools', 'pdf-tools'],
    ['a |+ block', 'name: |+\n  pdf-tools\n', 'pdf-tools'],
  ])('reads a %s name', (_, nameLine, want) => {
    expect(
      parseSkill(`---\n${nameLine}\ndescription: PDF helper\n---\nBody`)?.name,
    ).toBe(want);
  });

  it('keeps rejecting names that are only valid after trimming', () => {
    for (const nameLine of ['name: " pdf-tools "', 'name: pdf-tools # team']) {
      const skill = parseSkill(
        `---\n${nameLine}\ndescription: PDF helper\n---\nBody`,
      );
      expect(skill && validateSkill(skill)).toMatch(/^invalid name/);
    }
  });

  it.each([
    [
      'a quoted description holds a name: line',
      'name: pdf-tools # team\ndescription: "Extract text\n  name: other-skill"',
      {
        name: 'pdf-tools # team',
        description: 'Extract text name: other-skill',
      },
    ],
    [
      'a quoted field holds description: and name: lines',
      'name: pdf-tools\ndescription: Real text # kept\nlicense: "MIT\n  description: fake\n  name: other-skill"',
      { name: 'pdf-tools', description: 'Real text # kept' },
    ],
    [
      'a block field holds description: and name: lines',
      'notes: |\n  description: fake\n  name: other-skill\nname: pdf-tools\ndescription: Real text',
      { name: 'pdf-tools', description: 'Real text' },
    ],
    [
      'the name key is quoted',
      '"name": pdf-tools\ndescription: Real text',
      { name: 'pdf-tools', description: 'Real text' },
    ],
    [
      'the name key is explicit',
      '? name\n: pdf-tools\ndescription: Real text',
      { name: 'pdf-tools', description: 'Real text' },
    ],
    [
      'the name is on the next line',
      'name:\n  pdf-tools\ndescription: Real text',
      { name: 'pdf-tools', description: 'Real text' },
    ],
    [
      'the front matter is a one-line flow mapping',
      '{name: pdf-tools, description: Real text}',
      { name: 'pdf-tools', description: 'Real text' },
    ],
    [
      'the description has a tag and a comment',
      'name: pdf-tools\ndescription: !!str Real text # kept',
      { name: 'pdf-tools', description: '!!str Real text # kept' },
    ],
    [
      'the description starts with a ! word',
      'name: pdf-tools\ndescription: !important Use for PDFs',
      { name: 'pdf-tools', description: '!important Use for PDFs' },
    ],
    [
      'a wrapped description has # on a later line',
      'name: pdf-tools\ndescription: Use for PDF exports.\n  Fixes #123 and #456 bugs.',
      {
        name: 'pdf-tools',
        description: 'Use for PDF exports. Fixes #123 and #456 bugs.',
      },
    ],
    [
      'only a comment follows the colon',
      'name: pdf-tools\ndescription: # note\n  Real text',
      { name: 'pdf-tools', description: 'Real text' },
    ],
    [
      'the description is an alias (read as written, as before)',
      'base: &d Real text\nname: pdf-tools\ndescription: *d',
      { name: 'pdf-tools', description: '*d' },
    ],
    [
      'a wrapped line starts with # (a YAML comment, as before)',
      'name: pdf-tools\ndescription: Triage issues. Use when the user mentions issue\n  #123 or a bug report.',
      {
        name: 'pdf-tools',
        description: 'Triage issues. Use when the user mentions issue',
      },
    ],
    [
      'a top-level comment follows the description',
      'name: pdf-tools\ndescription: Real text\n# section\nlicense: MIT',
      { name: 'pdf-tools', description: 'Real text' },
    ],
    [
      'an indented comment follows the description',
      'name: pdf-tools\ndescription: Real text\n  # TODO: shorten\nlicense: MIT',
      { name: 'pdf-tools', description: 'Real text' },
    ],
    [
      'a key is written twice (the last one wins)',
      'name: pdf-tools\ndescription: First\ndescription: >\n  Second text',
      { name: 'pdf-tools', description: 'Second text' },
    ],
    [
      'an indented comment follows the name',
      'name: pdf-tools\n  # main skill\ndescription: Real text',
      { name: 'pdf-tools', description: 'Real text' },
    ],
  ])('reads each value from its own key when %s', (_, front, want) => {
    const skill = parseSkill(`---\n${front}\n---\nBody`);
    expect({ name: skill?.name, description: skill?.description }).toEqual(
      want,
    );
  });

  it.each([
    [
      'a > block',
      'description: >\n  Extract text\n  and tables.\nauthor: @team',
      '>',
    ],
    [
      'a > block with a comment',
      'description: > # note\n  Extract text.\nauthor: @team',
      '> # note',
    ],
    [
      'wrapped text',
      'description: Extract text\n  and tables.\nauthor: @team',
      'Extract text',
    ],
    [
      'a nested description',
      'description: Extract text.\nmetadata:\n  description: nested\nauthor: @team',
      'nested',
    ],
    [
      'a list under an empty description',
      'description:\n  - Extract PDFs\nauthor: @team',
      undefined,
    ],
  ])(
    'reads %s as before when strict YAML rejects another line',
    (_, front, want) => {
      expect(parseSkill(`---\nname: x\n${front}\n---\nBody`)?.description).toBe(
        want,
      );
    },
  );

  it('reads a name written as a block as before when strict YAML rejects another line', () => {
    expect(
      readSkill('---\nname: >\n  x\ndescription: Use when: y\n---\nBody'),
    ).toEqual({
      skill: { name: '>', description: 'Use when: y', body: 'Body' },
      joined: false,
    });
  });

  it('refuses a quoted field with a comment as before when strict YAML rejects another line', () => {
    expect(
      readSkill(
        '---\nname: x\ndescription: Use when: y\nversion: "1.0" # bump\n---\nBody',
      ).error,
    ).toMatch(/^invalid front matter: /);
  });

  it.each([
    ['a > block', 'description: >\n  Extract text\n  and tables.', true],
    ['a | block', 'description: |\n  Extract text.', true],
    ['wrapped text', 'description: Extract text\n  and tables.', true],
    ['quoted wrapped text', 'description: "Extract text\n  and tables."', true],
    ['one line', 'description: Extract text and tables.', false],
    ['one quoted line', 'description: "Extract text and tables."', false],
    ['one line read by the line reader', 'description: Use when: y', false],
  ])('says whether %s was written over several lines', (_, front, joined) => {
    expect(readSkill(`---\nname: x\n${front}\n---\nBody`).joined).toBe(joined);
  });

  it('reads a key line indented by mistake when strict YAML rejects it', () => {
    expect(
      parseSkill(
        '---\nname: pdf-tools\n  description: Use when: the user mentions PDFs.\n---\nBody',
      ),
    ).toEqual({
      name: 'pdf-tools',
      description: 'Use when: the user mentions PDFs.',
      body: 'Body',
    });
  });

  it('reads very large front matter that strict YAML rejects', () => {
    const keys = Array.from({ length: 130_000 }, (_, i) => `k${i}: v`);
    const front = ['author: @team', ...keys, 'name: x', 'description: d'];
    expect(parseSkill(`---\n${front.join('\n')}\n---\nBody`)?.name).toBe('x');
  }, 20_000);

  it('reads front matter with many keys', () => {
    const keys = Array.from({ length: 50_000 }, (_, i) => `k${i}: v`);
    const front = [...keys, 'name: x', 'description: Real text'].join('\n');
    expect(parseSkill(`---\n${front}\n---\nBody`)?.description).toBe(
      'Real text',
    );
  }, 20_000);

  it('reads indented front matter when strict YAML rejects it', () => {
    expect(
      parseSkill(
        '---\n  name: x\n  description: Use when: the user mentions PDFs.\n---\nBody',
      ),
    ).toEqual({
      name: 'x',
      description: 'Use when: the user mentions PDFs.',
      body: 'Body',
    });
  });

  it('reads a quoted description that starts with a block symbol', () => {
    const skill = {
      name: 'quotes',
      description: '> # blockquote helper',
      body: 'Body',
    };
    expect(validateSkill(skill)).toBeNull();
    expect(parseSkill(serializeSkill(skill))).toEqual(skill);
    expect(
      parseSkill(
        `${serializeSkill(skill).replace('---\n\n', 'author: @team\n---\n\n')}`,
      )?.description,
    ).toBe('> # blockquote helper');
  });

  it('still loads a description damaged to a block symbol, so it can be repaired', () => {
    for (const description of ['>', '|-', '>2']) {
      expect(isBlockSymbolDescription(description)).toBe(true);
      expect(validateSkill({ name: 'x', description, body: 'b' })).toBeNull();
      expect(
        parseSkill(serializeSkill({ name: 'x', description, body: 'b' }))
          ?.description,
      ).toBe(description);
    }
    expect(isBlockSymbolDescription('> # blockquote helper')).toBe(false);
    expect(
      parseSkill('---\nname: x\ndescription: >\n---\nBody')?.description,
    ).toBe('>');
    expect(
      parseSkill('---\nname: x\ndescription: >\nauthor: @team\n---\nBody')
        ?.description,
    ).toBe('>');
  });

  it('reads a description with a long run of spaces', () => {
    const spaces = ' '.repeat(200_000);
    const oneLine = parseSkill(
      `---\nname: x\ndescription: a${spaces}b\n---\nB`,
    );
    const block = parseSkill(
      `---\nname: x\ndescription: |\n  a${spaces}\n  ${spaces}b\n---\nB`,
    );
    expect(oneLine?.description).toBe(`a${spaces}b`);
    expect(block?.description).toBe('a b');
  });

  it('reads a block with a long run of blank lines', () => {
    const blank = '\n'.repeat(200_000);
    expect(
      parseSkill(`---\nname: x\ndescription: |\n  a${blank}  b\n---\nB`)
        ?.description,
    ).toBe('a b');
  });

  it.each([
    ['a list', 'description:\n  - Extract PDFs\n  - Use when asked'],
    ['a map', 'description:\n  en: Extract PDFs'],
    [
      'empty with only a comment under it',
      'description:\n  # TODO\nlicense: MIT',
    ],
  ])('refuses a description that is %s', (_, front) => {
    expect(readSkill(`---\nname: x\n${front}\n---\nBody`)).toEqual({
      error: 'missing name or description',
    });
  });

  it('says why a file is not a skill', () => {
    expect(readSkill('no front matter here')).toEqual({
      error: 'missing front matter',
    });
    expect(readSkill('---\nname: x\n---\nBody')).toEqual({
      error: 'missing name or description',
    });
    expect(
      readSkill('---\nname: x\ndescription: "broken\n---\nBody').error,
    ).toMatch(/^invalid front matter: /);
  });
});

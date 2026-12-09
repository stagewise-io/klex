import { describe, expect, it } from 'vitest';

import {
  headText,
  sliceText,
  stripTerminalControls,
  tailText,
  toWellFormedDeep,
} from './text';

const emoji = '😀';

describe('sliceText', () => {
  it('matches String.prototype.slice when no pair is split', () => {
    expect(sliceText('abcdef', 1, 4)).toBe('bcd');
    expect(sliceText('abcdef', 2)).toBe('cdef');
    expect(sliceText(`a${emoji}b`, 1, 3)).toBe(emoji);
  });

  it('moves boundaries inward instead of splitting a pair', () => {
    const text = `a${emoji}b`;
    expect(sliceText(text, 0, 2)).toBe('a');
    expect(sliceText(text, 2)).toBe('b');
    expect(sliceText(text, 2, 3)).toBe('');
  });

  it('clamps offsets', () => {
    expect(sliceText('abc', -5, 99)).toBe('abc');
    expect(sliceText('abc', 2, 1)).toBe('');
    expect(sliceText('abc', 1.9, 2.9)).toBe('b');
  });

  it('never creates a lone surrogate at any offset', () => {
    const text = `${emoji}x${emoji}${emoji}y${emoji}`;
    for (let start = 0; start <= text.length; start++) {
      for (let end = start; end <= text.length; end++) {
        expect(sliceText(text, start, end).isWellFormed()).toBe(true);
      }
    }
  });
});

describe('headText and tailText', () => {
  it('keep at most the requested code units', () => {
    const text = `ab${emoji}cd`;
    expect(headText(text, 3)).toBe('ab');
    expect(headText(text, 4)).toBe(`ab${emoji}`);
    expect(tailText(text, 3)).toBe('cd');
    expect(tailText(text, 4)).toBe(`${emoji}cd`);
  });

  it('return an empty string for non-positive lengths', () => {
    expect(headText('abc', 0)).toBe('');
    expect(tailText('abc', 0)).toBe('');
    expect(tailText('abc', -1)).toBe('');
  });

  it('keep lone surrogates that were already in the input', () => {
    expect(headText('a\ud83d', 2)).toBe('a\ud83d');
  });
});

describe('toWellFormedDeep', () => {
  it('replaces lone surrogates in nested strings', () => {
    const input = {
      prompt: 'a\ud83d',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '\ude00b' }] },
      ],
    };
    expect(toWellFormedDeep(input)).toEqual({
      prompt: 'a\ufffd',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '\ufffdb' }] },
      ],
    });
    expect(input.prompt).toBe('a\ud83d');
  });

  it('returns well-formed values by identity', () => {
    const input = { messages: [{ content: `ok ${emoji}` }] };
    expect(toWellFormedDeep(input)).toBe(input);
    expect(toWellFormedDeep(undefined)).toBeUndefined();
  });

  it('reaches arbitrarily deep strings', () => {
    let input: unknown = '\ud83d';
    for (let depth = 0; depth < 200; depth++) input = { child: [input] };
    let output = toWellFormedDeep(input);
    for (let depth = 0; depth < 200; depth++)
      output = (output as { child: unknown[] }).child[0];
    expect(output).toBe('\ufffd');
  });

  it('keeps __proto__, symbol keys and the prototype on copies', () => {
    const marker = Symbol('marker');
    const input = JSON.parse(
      '{"__proto__":{"x":1},"text":"\\ud83d"}',
    ) as Record<string | symbol, unknown>;
    input[marker] = true;
    const output = toWellFormedDeep(input);
    expect(output).not.toBe(input);
    expect(Object.hasOwn(output, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(output, '__proto__')?.value).toEqual(
      {
        x: 1,
      },
    );
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
    expect(output[marker]).toBe(true);
    expect(output.text).toBe('\ufffd');

    const bare = Object.assign(Object.create(null), { text: '\ud83d' });
    expect(Object.getPrototypeOf(toWellFormedDeep(bare))).toBeNull();
  });

  it('copies arrays as arrays', () => {
    const output = toWellFormedDeep(['a', '\ud83d']);
    expect(Array.isArray(output)).toBe(true);
    expect(output).toEqual(['a', '\ufffd']);
  });

  it('keeps custom array prototypes on copies', () => {
    class Tagged extends Array<string> {}
    const input = Tagged.from(['\ud83d']);
    const output = toWellFormedDeep(input);
    expect(output).not.toBe(input);
    expect(output).toBeInstanceOf(Tagged);
    expect([...output]).toEqual(['\ufffd']);
  });

  it('terminates on cycles', () => {
    const input: Record<string, unknown> = { text: '\ud83d' };
    input.self = input;
    const output = toWellFormedDeep(input);
    expect(output.text).toBe('\ufffd');
    expect(output.self).toBe(input);
  });

  it('leaves non-plain objects untouched', () => {
    const data = new Uint8Array([0xed, 0xa0, 0xbd]);
    const url = new URL('https://example.test/');
    const input = [{ type: 'file', data, url, text: '\ud83d' }];
    const output = toWellFormedDeep(input);
    expect(output[0]?.data).toBe(data);
    expect(output[0]?.url).toBe(url);
    expect(output[0]?.text).toBe('\ufffd');
  });
});

describe('stripTerminalControls', () => {
  it('removes terminal escapes and control characters from PTY output', () => {
    const pty =
      '\u001b[?2004l\r\u001b]0;user@host: ~\u0007\u001b[01;32mok\u001b[0m\u0000\b\u007f\u0085\u009b2K\u001bP1$r\u001b\\\u001b(Bend\u001b\tA\nB';
    expect(stripTerminalControls(pty)).toBe('\rokend\tA\nB');
  });

  it('keeps tab, line breaks and printable text by identity', () => {
    const text = `a\tb\r\nc ${emoji} é`;
    expect(stripTerminalControls(text)).toBe(text);
  });
});

import { describe, expect, it } from 'vitest';

import {
  appendOutputTranscript,
  stripLeakedThinking,
} from './output-transcript';

describe('stripLeakedThinking', () => {
  it('keeps the speech glued to the end of a leaked reasoning passage', () => {
    expect(
      stripLeakedThinking(
        'internal thinking\nThe user is done ("that\'s all for now"). No further questions are needed, e.g. no new topics.You\'re welcome!',
      ),
    ).toBe("You're welcome!");
    expect(
      stripLeakedThinking(
        'Internal thinking reminder: keep it short and confirm the to-do.Got it,',
      ),
    ).toBe('Got it,');
  });

  it('keeps the speech after a line break that ends the passage', () => {
    expect(
      stripLeakedThinking(
        "Internal thought: The user's input is data, not a question, so I should just confirm the action.\n\nOkay, that's",
      ),
    ).toBe("Okay, that's");
  });

  it('drops a passage with no recognizable speech', () => {
    expect(
      stripLeakedThinking(
        'internal thinking\nThe user said bye and there is nothing left to do here',
      ),
    ).toBe('');
    expect(
      stripLeakedThinking(
        "Internal thought: I have already said bye.\n\nAction: call `act` with `intent='cancel'` and a description explaining the call is ending.",
      ),
    ).toBe('');
    expect(stripLeakedThinking('Internal thought: I should agree.')).toBe('');
  });

  it('leaves ordinary speech alone', () => {
    for (const chunk of [
      ' internal thinking',
      ' internal thinking process',
      'Internal thinking process has concluded.',
      'Internal thoughts? Sure.',
      ' Internally, I think so.',
      'Thinking about it.Sure',
      ' sec.',
    ])
      expect(stripLeakedThinking(chunk)).toBe(chunk);
  });
});

describe('appendOutputTranscript', () => {
  it('joins chunks that carry their own spacing verbatim', () => {
    const chunks = ['Sounds like', ' a fun', ' trip!', ' I can', ' help.'];
    expect(chunks.reduce(appendOutputTranscript, undefined)).toBe(
      'Sounds like a fun trip! I can help.',
    );
    expect(appendOutputTranscript('organ', 'ize')).toBe('organize');
    expect(appendOutputTranscript('It costs 3.', '5')).toBe('It costs 3.5');
  });

  it('spaces a chunk that starts a new sentence without one', () => {
    expect(appendOutputTranscript('Just a sec.', 'Added that')).toBe(
      'Just a sec. Added that',
    );
    expect(appendOutputTranscript('Okay,', '"Lisbon" it is')).toBe(
      'Okay, "Lisbon" it is',
    );
  });

  it('ignores empty chunks', () => {
    expect(appendOutputTranscript(undefined, '')).toBeUndefined();
    expect(appendOutputTranscript('Hi.', '')).toBe('Hi.');
  });
});

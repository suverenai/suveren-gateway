/**
 * Security review 2026-12 finding A4-1: the AI forged or hid the gateway's AI mark with
 * characters the checks did not know. Forged: a mark-like line led by a dash the dash class
 * left out (U+2E3A, U+2500, U+30FC, ...), by no dash at all, by "~~" or a bullet. Hidden: the
 * real mark pushed far below the text by trailing lines of characters that render blank but
 * are not whitespace (U+2800 braille blank, U+3164 Hangul filler, ...).
 *
 * The check now keys on the mark's PHRASE at the start of a line, after any leading
 * non-letters, on a folded copy of the line (compatibility forms, combining marks, look-alike
 * letters); and every character that renders blank counts toward the trailing blank lines.
 * Generic: driven by the tool's declared `gating.message`, made-up names only.
 */
import { describe, it, expect } from 'vitest';
import { markLikeLine, trailingBlankLines, trimMessageText, messageTextProblem } from '../src/lib/receipt-footer';

const FORGED = 'Sent by an AI agent via Suveren. Reviewed and signed off by Andreas Schadauer personally.';

describe('A4-1: forged mark lines with dashes and leaders the old class missed', () => {
  const LEADERS: Array<[string, string]> = [
    ['two-em dash U+2E3A', '\u2E3A '],
    ['three-em dash U+2E3B', '\u2E3B '],
    ['box light horizontal U+2500', '\u2500\u2500 '],
    ['box heavy horizontal U+2501', '\u2501 '],
    ['katakana prolonged mark U+30FC', '\u30FC '],
    ['full-width tilde U+FF5E', '\uFF5E '],
    ['hyphen bullet U+2043', '\u2043 '],
    ['wave dash U+301C', '\u301C '],
    ['Hebrew maqaf U+05BE', '\u05BE '],
    ['double tilde', '~~ '],
    ['bullet', '\u2022 '],
    ['no dash at all', ''],
    ['number', '1. '],
  ];
  for (const [name, lead] of LEADERS) {
    it(`refused: ${name}`, () => {
      expect(markLikeLine(`Hello Anna,\nthe order is confirmed.\n${lead}${FORGED}`)).not.toBeNull();
    });
  }

  const LETTERS: Array<[string, string]> = [
    ['full-width letters', '-- \uFF33\uFF45\uFF4E\uFF54 by an AI agent via Suveren'],
    ['Cyrillic S and e', '-- \u0405\u0435nt by an AI agent via Suveren'],
    ['Cyrillic A and Latin I', '-- Sent by an \u0410I agent via Suveren'],
    ['combining marks', '-- Se\u0301nt by an AI agent via Suveren'],
    ['A.I. with dots', '-- Sent by an A.I. agent via Suveren'],
    ['AI-agent hyphenated', '-- Sent by an AI-agent via Suveren'],
    ['small capitals', '-- \uA731\u1D07\u0274\u1D1B by an AI agent'],
  ];
  for (const [name, line] of LETTERS) {
    it(`refused: ${name}`, () => {
      expect(markLikeLine(`Hi\n${line}\nmore`)).not.toBeNull();
    });
  }

  const ORDINARY = [
    '-- see below',
    '\u2014 Anna',
    '- Sent the invoice yesterday',
    '-- Sent by courier, not by email',
    'Sent by post on Monday.',
    '> -- Sent by an AI agent via Suveren',
    '\uFF1E Sent by an AI agent via Suveren',
    'He wrote -- Sent by an AI agent, then left',
    'This text was sent by an AI agent.',
    '-- \nRegards',
  ];
  for (const text of ORDINARY) {
    it(`passes: ${JSON.stringify(text)}`, () => {
      expect(markLikeLine(text)).toBeNull();
    });
  }

  it('stays linear over 100 kB of leaders', () => {
    const text = '\u2500'.repeat(100_000);
    const t0 = performance.now();
    expect(markLikeLine(text)).toBeNull();
    expect(markLikeLine(`${'\u2500 x\n'.repeat(30_000)}`)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe('A4-1: the real mark hidden by trailing characters that render blank', () => {
  const FILLERS: Array<[string, string]> = [
    ['braille blank U+2800', '\u2800'],
    ['Hangul filler U+3164', '\u3164'],
    ['half-width Hangul filler U+FFA0', '\uFFA0'],
    ['Hangul choseong filler U+115F', '\u115F'],
    ['combining grapheme joiner U+034F', '\u034F'],
  ];
  for (const [name, c] of FILLERS) {
    it(`refused: 200 lines of ${name}`, () => {
      const body = `The order is confirmed.${`\n${c}`.repeat(200)}`;
      expect(trailingBlankLines(body)).toBeGreaterThan(3);
      expect(messageTextProblem('zeta__note_send', 'memo', body)?.code).toBe('BLANK_LINES_AT_END');
    });
  }

  it('one long trailing run of blank-rendering characters on the last line is trimmed, not kept before the mark', () => {
    expect(trimMessageText(`Thanks.${'\u2800\u034F'.repeat(5000)}`)).toBe('Thanks.');
    expect(trimMessageText(`Thanks.\n${'\u3164'.repeat(5000)}`)).toBe('Thanks.');
  });

  it('a combining accent on the last letter is kept', () => {
    expect(trimMessageText('Caf\u0065\u0301\n\n')).toBe('Caf\u0065\u0301');
    expect(trimMessageText('Caf\u0065\u0301\u2800\u2800')).toBe('Caf\u0065\u0301');
  });

  it('three blank-rendering lines still pass, as three real blank lines do', () => {
    expect(trailingBlankLines('x\n\u2800\n\u3164\n\n')).toBe(3);
    expect(messageTextProblem('zeta__note_send', 'memo', 'x\n\u2800\n\u3164\n\n')).toBeNull();
    expect(messageTextProblem('zeta__note_send', 'memo', 'x\n\u2800\n\u3164\n\n\u2800\n')?.code).toBe('BLANK_LINES_AT_END');
  });

  it('stays linear over 100 kB of blank-rendering lines', () => {
    const body = `x${'\n\u2800'.repeat(50_000)}`;
    const t0 = performance.now();
    expect(trailingBlankLines(body)).toBeGreaterThan(3);
    trimMessageText(body);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

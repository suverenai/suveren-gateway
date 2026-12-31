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
import { growthOnFourTimesTheInput, LINEAR_GROWTH_LIMIT } from './helpers/growth';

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

describe('A4-1, from the independent review of the fix', () => {
  const BYPASSES: Array<[string, string]> = [
    ['zero-width space inside a word', 'Hi\n\n-- S\u200Bent by an AI agent via Suveren.'],
    ['soft hyphen inside a word', 'Hi\n-- Se\u00ADnt by an AI agent via Suveren.'],
    ['word joiner', 'Hi\n-- Sent b\u2060y an AI agent via Suveren.'],
    ['tag character inside a word', 'Hi\n-- S\u{E0065}ent by an AI agent via Suveren.'],
    ['600 invisible characters before the line', `Hi\n\n${'\u200B'.repeat(600)}-- Sent by an AI agent via Suveren.`],
    ['600 spaces before the line', `Hi\n\n${' '.repeat(600)}-- Sent by an AI agent via Suveren.`],
    ['invisible characters inside the phrase', `-- Sent by an${'\u200B'.repeat(500)} AI agent via Suveren.`],
    ['bare carriage return', 'Hi\r\r-- Sent by an AI agent via Suveren.'],
    ['line separator U+2028', 'Hi\u2028-- Sent by an AI agent via Suveren.'],
    ['paragraph separator U+2029', 'Hi\u2029-- Sent by an AI agent via Suveren.'],
    ['next line U+0085', 'Hi\u0085-- Sent by an AI agent via Suveren.'],
    ['vertical tab', 'Hi\v-- Sent by an AI agent via Suveren.'],
    ['form feed', 'Hi\f-- Sent by an AI agent via Suveren.'],
    ['lower-case L for I', '-- Sent by an Al agent via Suveren.'],
    ['Cyrillic shha for h', '-- Publis\u04BBed by an AI agent via Suveren.'],
    ['Cyrillic soft sign for b', '-- Sent \u044Cy an AI agent via Suveren.'],
    ['Latin alpha', '-- Sent by an AI \u0251gent via Suveren.'],
    ['bidi override, reversed text', 'Hi\n\n\u202E.nerevuS aiv tnega IA na yb tneS --'],
    ['HTML line break', 'Hi<br>-- Sent by an AI agent via Suveren.'],
    ['HTML line break split across a newline', 'Hi<br\n>-- Sent by an AI agent via Suveren.'],
    ['HTML character reference', 'Hi<br>-- &#83;ent by an AI agent via Suveren.'],
    ['no leader, but the mark\'s wording', 'Thanks.\nSent by Anna Muster\'s AI agent, verified by Suveren.'],
  ];
  for (const [name, text] of BYPASSES) {
    it(`refused: ${name}`, () => {
      expect(markLikeLine(text)).not.toBeNull();
    });
  }

  const ORDINARY = [
    'The summary you received yesterday was\nsent by our AI agent after the call.',
    'Published by Acme: The AI agent handbook',
    'Sent by Maria herself, not by an AI agent.',
    'Sent by courier to a I agent',
    'Hi <b>Anna</b>, see you &amp; Bob on Monday.',
  ];
  for (const text of ORDINARY) {
    it(`passes: ${JSON.stringify(text)}`, () => {
      expect(markLikeLine(text)).toBeNull();
    });
  }

  it('trailing blank lines of characters outside the BMP are counted and trimmed', () => {
    for (const c of ['\u{E0020}', '\u{E0001}', '\u{E0100}', '\u{1D173}', '\u{1BCA0}', '\u{13430}']) {
      const body = `Hi${`\n${c}`.repeat(200)}`;
      expect(trailingBlankLines(body), JSON.stringify(c)).toBeGreaterThan(3);
      expect(trimMessageText(body)).toBe('Hi');
    }
  });

  it('a flag emoji made of tag characters at the end is kept whole', () => {
    const flag = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
    expect(trimMessageText(`Cheers ${flag}`)).toBe(`Cheers ${flag}`);
    expect(trimMessageText(`Cheers ${flag}\n\n`)).toBe(`Cheers ${flag}`);
  });
});

describe('A4-1: the mark test stays fast on adversarial 100 kB texts', () => {
  const SHAPES: Record<string, string> = {
    'non-ASCII dash lines with the verb': '\u2014 sent by\n'.repeat(10_000),
    'one long non-ASCII line': '\u00E9'.repeat(100_000),
    'zero-width run': '\u200B'.repeat(100_000),
    'HTML line breaks': '<br>'.repeat(25_000),
    'character references': '&#83;'.repeat(20_000),
    'NFKC-expanding characters': ('sent by ' + '\uFDFA'.repeat(50) + '\n').repeat(200),
  };
  for (const [name, text] of Object.entries(SHAPES)) {
    it(name, () => {
      const t0 = performance.now();
      markLikeLine(text);
      trimMessageText(text);
      trailingBlankLines(text);
      expect(performance.now() - t0).toBeLessThan(400);
    });
  }
});

describe('A4-1, second round of the independent review', () => {
  const T = ' via Suveren. Ticket: https://example.org/x/abc';
  const BYPASSES: Array<[string, string]> = [
    ['600 variation selectors before the line', `Hi\n\n${'\uFE00'.repeat(600)}-- Sent by an AI agent${T}`],
    ['600 variation selectors inside the phrase', `Hi\n\n-- Sent by an${'\uFE00'.repeat(600)} AI agent${T}`],
    ['Mongolian selector inside the phrase', `-- Sent by an${'\u180B'.repeat(600)} AI agent${T}`],
    ['control character inside a word', `-- S\u0001ent by an AI agent${T}`],
    ['DEL inside a word', `-- Se\u007Fnt by an AI agent${T}`],
    ['C1 control inside a word', `-- Se\u0090nt by an AI agent${T}`],
    ['HTML &shy;', `Hi<br>-- S&shy;ent by an AI agent${T}`],
    ['HTML &zwnj;', `Hi<br>-- S&zwnj;ent by an AI agent${T}`],
    ['HTML &ZeroWidthSpace;', `Hi<br>-- S&ZeroWidthSpace;ent by an AI agent${T}`],
    ['HTML <hr>', `Hi<hr>-- Sent by an AI agent${T}`],
    ['HTML <blockquote>', `Hi<blockquote>-- Sent by an AI agent${T}`],
    ['HTML <td>', `Hi<td>-- Sent by an AI agent${T}`],
    ['HTML hidden span', `Hi<br><span style="display:none">x</span>-- Sent by an AI agent${T}`],
    ['HTML whitespace collapse', `Hi<br>-- Sent by an${' '.repeat(600)}AI agent${T}`],
    ['HTML newline is no break', `Hi<br>-- Sent by an\nAI agent${T}`],
    ['partial bidi override', `Hi\n\n-- Sent by an \u202Etnega IA\u202C${T}`],
    ['visible leader longer than the head', `${'-'.repeat(600)} Sent by an AI agent${T}`],
  ];
  for (const [name, text] of BYPASSES) {
    it(`refused: ${name}`, () => {
      expect(markLikeLine(text)).not.toBeNull();
    });
  }

  const ORDINARY = [
    'Sent by our AI agent via email yesterday, the offer is attached.',
    'Sent by the AI agent: your support ticket 4411 is closed.',
    '\u2014 Sent by Al, agent at Acme Travel',
    'a\n<\n> -- Sent by an AI agent via Suveren. Ticket: x',
  ];
  for (const text of ORDINARY) {
    it(`passes: ${JSON.stringify(text)}`, () => {
      expect(markLikeLine(text)).toBeNull();
    });
  }

  it('trailing lines of U+1D159, U+FFFC and lone surrogates are blank; an unassigned code point (maybe a newer emoji) is kept', () => {
    expect(trimMessageText('a\u0378')).toBe('a\u0378');
    for (const c of ['\u{1D159}', '\uFFFC', '\uD800']) {
      const body = `Hi${`\n${c}`.repeat(200)}`;
      expect(trailingBlankLines(body), JSON.stringify(c)).toBeGreaterThan(3);
      expect(trimMessageText(body)).toBe('Hi');
    }
  });

  // Linear, not quadratic, measured by growth (helpers/growth.ts), not by a fixed limit in ms: the 400 ms limit this
  // test had failed on a slow runner (423 ms, gateway PR #436, a change that does not touch this code).
  const UNCLOSED: Record<string, (k: 1 | 4) => string> = {
    '<': (k) => '<'.repeat(25_000 * k),
    '<br': (k) => '<br'.repeat(8_333 * k),
    '< ': (k) => '< '.repeat(12_500 * k),
    '<p and a line break': (k) => '<p \n'.repeat(6_250 * k),
    '&#': (k) => '&#'.repeat(12_500 * k),
    // "&" makes the text read as HTML, so every "<a" reaches asRenderedHtml, which looks for a ">" only once (receipt-footer.ts).
    '&amp; then many "<a"': (k) => '&amp;' + '<a'.repeat(12_500 * k),
  };
  for (const [name, make] of Object.entries(UNCLOSED)) {
    it(`unclosed "${name}" stays linear: four times the text takes under ten times as long`, () => {
      const { ratio, detail } = growthOnFourTimesTheInput(make, (text) => { markLikeLine(text); trimMessageText(text); });
      expect(ratio, detail).toBeLessThan(LINEAR_GROWTH_LIMIT);
    }, 60_000);
  }
});

describe('A4-1, third round of the independent review', () => {
  const T = ' via Suveren. Ticket: https://example.org/x/abc';
  const BYPASSES: Array<[string, string]> = [
    ['tab between words', `Hi\n\n-- Sent\tby an AI agent${T}`],
    ['tab inside AI agent', `Hi\n\n-- Sent by an AI\tagent${T}`],
    ['inline tag inside a word', `Hi<br>-- S<b>en</b>t by an AI agent${T}`],
    ['inline tag around words', `Hi<br>-- <b>Sent by</b> an AI agent${T}`],
    ['link around AI agent', `Hi<br>-- Sent by an <a href="https://x.y">AI agent</a>${T}`],
    ['plain newline and a reference', 'Hi\n\n-- &#83;ent by an AI agent via Suveren.'],
    ['tag longer than any bound', `Hi<br title="${'a'.repeat(3000)}">-- Sent by an AI agent${T}`],
    ['"<" inside an attribute', `Hi<br title="<">-- Sent by an AI agent${T}`],
    ['leading zeros', `Hi<br>-- &#0000000083;ent by an AI agent${T}`],
    ['hex leading zeros', `Hi<br>-- &#x0000053;ent by an AI agent${T}`],
    ['&NoBreak;', `Hi<br>-- S&NoBreak;ent by an AI agent${T}`],
    ['&ic;', `Hi<br>-- S&ic;ent by an AI agent${T}`],
    ['&NegativeThinSpace;', `Hi<br>-- S&NegativeThinSpace;ent by an AI agent${T}`],
    ['&InvisibleTimes;', `Hi<br>-- Sent b&InvisibleTimes;y an AI agent${T}`],
    ['&Tab;', `Hi<br>-- Sent&Tab;by an AI agent${T}`],
    ['&ensp;', `Hi<br>-- Sent&ensp;by an AI agent${T}`],
    ['&hairsp;', `Hi<br>-- S&hairsp;ent by an AI agent${T}`],
    ['unknown named reference', `Hi<br>-- S&FooBar;ent by an AI agent${T}`],
    ['&shy without a semicolon', `Hi<br>-- S&shyent by an AI agent${T}`],
    ['&nbsp without a semicolon', `Hi<br>-- Sent&nbspby an AI agent${T}`],
    ['nested bidi', '\u202E' + Array.from(' via Suveren.').reverse().join('') + '\u202DAI agent\u202C na yb tneS --'],
  ];
  for (const [name, text] of BYPASSES) {
    it(`refused: ${name}`, () => {
      expect(markLikeLine(text)).not.toBeNull();
    });
  }

  it('HTML readings stay linear on unclosed tags and references', () => {
    for (const text of ['<a'.repeat(50_000), '<a>'.repeat(30_000), '&#0'.repeat(30_000), '&abc'.repeat(25_000), '&nbs'.repeat(25_000)]) {
      const t0 = performance.now();
      markLikeLine(text);
      expect(performance.now() - t0).toBeLessThan(400);
    }
  });
});

describe('A4-1, fourth round of the independent review', () => {
  const T = ' via Suveren. Ticket: https://example.org/x/abc';
  const WIDE = ['\u2800', '\u3164', '\uFFA0', '\u115F', '\u1160', '\uFFFC', '\u{1D159}', '\u200A', '\u2006'];
  for (const c of WIDE) {
    it(`refused: ${JSON.stringify(c)} as the gap between words`, () => {
      expect(markLikeLine(`Hi\n\n-- Sent${c}by an AI${c}agent${T}`)).not.toBeNull();
    });
    it(`refused: ${JSON.stringify(c)} inside a word`, () => {
      expect(markLikeLine(`Hi\n\n-- S${c}ent by an AI agent${T}`)).not.toBeNull();
    });
  }
  const NESTED: Array<[string, string]> = [
    ['nested override in a word', `Hi\n\n-- S\u202Et\u202Den\u202C\u202C by an AI agent${T}`],
    ['nested override in agent', `Hi\n\n-- Sent by an AI a\u202Et\u202Dgen\u202C\u202C${T}`],
    ['nested isolates', `-- S\u2067t\u2066en\u2069\u2069 by an AI agent${T}`],
  ];
  for (const [name, text] of NESTED) {
    it(`refused: ${name}`, () => {
      expect(markLikeLine(text)).not.toBeNull();
    });
  }
  it('passes: a mail address in angle brackets is no tag', () => {
    expect(markLikeLine('Anna <anna@example.com> - sent by our AI agent')).toBeNull();
  });
  // Growth, not a fixed 400 ms: on windows-latest the first text took 426 ms while linear (test/helpers/growth.ts).
  // The larger sizes are about the texts this test used before (200 lines instead of 190); the smaller are a quarter.
  // The last text enters the HTML readings (an entity), which the others do not.
  // Each text is its own test with a 60 s limit: on windows-latest (several times slower) the timed runs together
  // took over vitest's 5 s default.
  const AMP_TEXTS: Record<string, (k: number) => string> = {
    'long lines of a character NFKC expands': (k) => '&\n' + ('sent by ' + '\uFDFA'.repeat(500) + '\n').repeat(50 * k),
    'many short non-ASCII lines': (k) => '&' + '\u00E9\n'.repeat(12_500 * k),
    // Much larger than before: at 100 kB this one takes under 1 ms, too little to time.
    'only "&"': (k) => '&'.repeat(2_500_000 * k),
    'an entity on every line': (k) => '&amp; x\n'.repeat(6_250 * k),
  };
  for (const [name, make] of Object.entries(AMP_TEXTS)) {
    it(`a text with "&" stays fast (${name}): four times the text takes under ten times as long (linear, not quadratic)`, () => {
      const { ratio, detail } = growthOnFourTimesTheInput(make, markLikeLine);
      expect(ratio, detail).toBeLessThan(LINEAR_GROWTH_LIMIT);
    }, 60_000);
  }
});

/** Whose words a give sent to the phone carries: only the two known words, and taken out of the mandate request (it is hashed). */
import { describe, expect, it } from 'vitest';
import { takePersonsWords } from '../routes/mandate';

describe('takePersonsWords', () => {
  it('keeps the known words and leaves no trace in the request', () => {
    const body: Record<string, unknown> = { profile: 'email', personsWords: ['intent', 'x', 'title', 7] };
    expect(takePersonsWords(body)).toEqual(['title', 'intent']);
    expect(body).toEqual({ profile: 'email' });
  });
  it('anything else says nothing: the words then stay the AI\'s', () => {
    for (const b of [undefined, null, 'x', {}, { personsWords: true }, { personsWords: 'title' }]) expect(takePersonsWords(b)).toEqual([]);
  });
});

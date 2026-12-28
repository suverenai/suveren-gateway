import { describe, it, expect } from 'vitest';
import { resolveProposalLinks, templateOrigin } from './proposal-links';

/**
 * These links exist because the protocol says it "verifies commitment, not
 * comprehension". It cannot check that the human understood what they approved,
 * which puts the whole burden here: an approval screen showing only an opaque
 * identifier produces a signature, not a decision.
 *
 * So the failure that matters is not "a link is missing" — it is "a link is
 * present and wrong", because that teaches people to approve without clicking.
 * And a link the AI points is worse than wrong (security review 2026-12, 5b):
 * the AI may never put a control on the approver's card.
 */
const BOUND = { repo: 'allowed_repos' };
const LINKS = [
  { label: 'View repository', template: 'https://github.com/{repo}' },
];

describe('resolveProposalLinks', () => {
  it('substitutes a bound argument into a fixed-origin template', () => {
    const out = resolveProposalLinks(LINKS, { repo: 'humanagencyprotocol/hap-protocol' }, BOUND);
    expect(out.map(l => l.href)).toEqual(['https://github.com/humanagencyprotocol/hap-protocol']);
  });

  it('5b: a template whose origin is a placeholder gives NO link, whatever the AI passes', () => {
    // The deploy card used to declare `{deployment_url}`: the AI chose the whole target of the button.
    const links = [{ label: 'Open this build', template: '{deployment_url}' }];
    for (const bound of [{}, { deployment_url: 'x' }]) {
      expect(resolveProposalLinks(links, { deployment_url: 'https://evil.example/sign-in' }, bound)).toEqual([]);
    }
    for (const template of ['https://{host}/x', 'https://github.com:{port}/x', 'https://{sub}.github.com/x', 'https://github.com{repo}', '//github.com/{repo}']) {
      expect(resolveProposalLinks([{ label: 'x', template }], { host: 'evil.example', port: '1', sub: 'a', repo: 'a/b' },
        { host: 1, port: 1, sub: 1, repo: 1 })).toEqual([]);
    }
  });

  it('5b: an argument that is not bound never fills a link', () => {
    // `deployment_url` is nonContentArgs: sent, not sealed, not mapped to any limit. Free for the AI.
    const links = [{ label: 'x', template: 'https://github.com/{repo}?u={deployment_url}' }];
    expect(resolveProposalLinks(links, { repo: 'a/b', deployment_url: 'https://evil.example' }, BOUND)).toEqual([]);
    expect(resolveProposalLinks(LINKS, { repo: 'a/b' }, undefined)).toEqual([]);
    expect(resolveProposalLinks(LINKS, { repo: 'a/b' }, [])).toEqual([]);
    expect(resolveProposalLinks(LINKS, { repo: 'a/b' }, ['repo'])).toHaveLength(1);
    expect(resolveProposalLinks(LINKS, { repo: 'a/b' }, new Set(['repo']))).toHaveLength(1);
  });

  it('5b: a bound value cannot move the link to another origin', () => {
    for (const repo of ['@evil.example', 'x@evil.example/y', '//evil.example', '../../evil', 'a/../../b', 'a//b', '%2F%2Fevil.example', 'a\\b']) {
      const out = resolveProposalLinks(LINKS, { repo }, BOUND);
      for (const l of out) expect(new URL(l.href).origin).toBe('https://github.com');
    }
    // A host-shaped value stays a path on the template's own host, encoded.
    expect(resolveProposalLinks(LINKS, { repo: 'evil.example/x?y#z' }, BOUND)[0].href).toBe('https://github.com/evil.example/x%3Fy%23z');
  });

  it('a value that cannot be encoded (lone surrogate) drops the link, never breaks the card (review)', () => {
    expect(() => resolveProposalLinks(LINKS, { repo: 'a\ud800' }, BOUND)).not.toThrow();
    expect(resolveProposalLinks(LINKS, { repo: 'a\ud800' }, BOUND)).toEqual([]);
    expect(resolveProposalLinks([{ label: 'x', template: 'https://h.example/?q={repo}' }], { repo: '\ud800' }, BOUND)).toEqual([]);
  });

  it('only an argument whose own value goes into the ticket fills a link, not one checked through a transform (review)', () => {
    const mapping = { title: { field: 'title_length', transform: 'length' }, amount: { field: 'amount', divisor: 100 }, repo: { field: 'allowed_repos' }, list: ['a', { field: 'b' }] };
    const one = (k: string) => resolveProposalLinks([{ label: 'x', template: `https://h.example/{${k}}` }], { [k]: 'v' }, mapping);
    expect(one('title')).toEqual([]);
    expect(one('amount')).toEqual([]);
    expect(one('repo')).toHaveLength(1);
    expect(one('list')).toHaveLength(1);
  });

  it('encodes a value in the query, slash included', () => {
    const out = resolveProposalLinks([{ label: 'x', template: 'https://h.example/search?q={repo}' }], { repo: 'a/b&c=d' }, BOUND);
    expect(out[0].href).toBe('https://h.example/search?q=a%2Fb%26c%3Dd');
  });

  it('DROPS a link whose argument is missing, rather than half-filling it', () => {
    // `https://github.com/{repo}` looks clickable and goes nowhere. A broken
    // link on an approval screen is worse than no link: it trains the reviewer
    // to stop clicking, which removes the only inspection step there is.
    expect(resolveProposalLinks(LINKS, {}, BOUND)).toEqual([]);
    expect(resolveProposalLinks(LINKS, { repo: '' }, BOUND)).toEqual([]);
  });

  it('drops anything that is not http(s)', () => {
    // A manifest is data. An agent that could influence it must not be able to
    // put javascript:, data: or file: URLs in front of the person approving.
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'ftp://host/x']) {
      expect(resolveProposalLinks([{ label: 'x', template: bad }], {}, BOUND)).toEqual([]);
    }
  });

  it('drops a template with a leftover placeholder', () => {
    expect(resolveProposalLinks([{ label: 'x', template: 'https://h/{a}/{b}' }], { a: '1' }, { a: 1, b: 1 })).toEqual([]);
  });

  it('ignores non-string argument values', () => {
    // An object or array would stringify to junk like [object Object].
    expect(resolveProposalLinks([{ label: 'x', template: 'https://h/{o}' }], { o: { a: 1 } }, { o: 1 })).toEqual([]);
    expect(resolveProposalLinks([{ label: 'x', template: 'https://h/{a}' }], { a: [1, 2] }, { a: 1 })).toEqual([]);
  });

  it('accepts numbers, which are legitimate ids', () => {
    const out = resolveProposalLinks([{ label: 'x', template: 'https://h/{id}' }], { id: 5711436571 }, { id: 'x' });
    expect(out[0].href).toBe('https://h/5711436571');
  });

  it('returns nothing when a manifest declares no links', () => {
    expect(resolveProposalLinks(undefined, { repo: 'a/b' }, BOUND)).toEqual([]);
    expect(resolveProposalLinks([], { repo: 'a/b' }, BOUND)).toEqual([]);
  });

  it('carries the description through for the link title', () => {
    const out = resolveProposalLinks(
      [{ label: 'Open', template: 'https://h/x', description: 'Look at what would go live' }], {}, BOUND,
    );
    expect(out[0].description).toBe('Look at what would go live');
  });
});

describe('templateOrigin', () => {
  it('is the written-out origin, or null', () => {
    expect(templateOrigin('https://github.com/{repo}')).toBe('https://github.com');
    expect(templateOrigin('http://localhost:8080/x?y={a}')).toBe('http://localhost:8080');
    for (const t of ['{u}', 'https://{h}/', 'https://a@b/', 'https:///x', 'ftp://h/', ' https://h/']) expect(templateOrigin(t)).toBeNull();
  });
});

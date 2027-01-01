import type { Plugin } from 'vite';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

/**
 * `virtual:headline-templates`: the headline sentences of the connectors Suveren ships (content/integrations/*.json), read when the
 * phone app is built and part of its own code. Only what the headline needs leaves the manifest: the sentence, the currency field and
 * the area. Nothing is ever loaded at run time, so nobody but Suveren can write a word of a headline (src/lib/headline-templates.ts).
 */
const ID = 'virtual:headline-templates';
const DIR = fileURLToPath(new URL('../../content/integrations/', import.meta.url));

interface ToolRule { summary?: string; profile?: string; display?: { currencyField?: string } }
interface Manifest { id?: string; profile?: string; toolGating?: { overrides?: Record<string, ToolRule | null> } }

export function shippedTemplates(dir = DIR): unknown[] {
  return readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'index.json').sort().map((f) => {
    const m = JSON.parse(readFileSync(join(dir, f), 'utf8')) as Manifest;
    const overrides: Record<string, ToolRule> = {};
    for (const [tool, o] of Object.entries(m.toolGating?.overrides ?? {})) {
      if (!o?.summary) continue;
      const currencyField = o.display?.currencyField;
      overrides[tool] = { summary: o.summary, ...(o.profile ? { profile: o.profile } : {}), ...(currencyField ? { display: { currencyField } } : {}) };
    }
    return { id: m.id, profile: m.profile, toolGating: { overrides } };
  }).filter((m) => Object.keys(m.toolGating.overrides).length > 0);
}

export function headlineTemplates(): Plugin {
  return {
    name: 'suveren-headline-templates',
    resolveId: (id) => (id === ID ? `\0${ID}` : undefined),
    load: (id) => (id === `\0${ID}` ? `export default ${JSON.stringify(shippedTemplates())};` : undefined),
  };
}

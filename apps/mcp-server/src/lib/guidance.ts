/**
 * Guidance — the words that let an AI with only the gateway's tools lead a
 * person from "nothing is set up" to "this works".
 *
 * Everything here is built from data: the connector manifests (what exists,
 * what its documents are, who saves them), the profiles (area names), the
 * mandates the person holds and the Setup mandate's own scope. No connector,
 * profile or field name is written in this file. The wording of the UI labels
 * ("Mandates", "+ New mandate", "Give a mandate", "Connectors", "What the AI
 * may attach") is the one place the page's own words appear: they are what the
 * person will see, so the AI must name them exactly.
 *
 * Pure: no I/O. The callers (mandate-brief.ts, tools/authorizations.ts,
 * tool-proxy.ts) hand in facts; tests hand in several different manifests.
 */

import { attachmentSourcesFieldDeclared, attachmentSourcesValue, isAttachmentSourceAllowed, type AttachmentPolicyProfileLike } from './attachment-policy';
import { isDocumentSourcesField, atLeastOneGroups, boundGovernsActions } from '@hap/core/scope-rules';
import { classifyEnumSwitches } from './read-gate';
import { approvalLine, type ApprovalFacts } from './approval-guidance';

// ─── Inputs (narrow views, so tests and callers need no full types) ─────────

export interface GuideDocument { title?: string; label?: string; description?: string; savedBy?: string }

export interface GuideManifest {
  id: string;
  name: string;
  description?: string;
  /** The connector's own area (profile short name or full id). */
  profile?: string;
  /** An entry marked `simulationOnly` is shown only while the gateway is in test mode. */
  setupGuide?: Array<{ title: string; description?: string; simulationOnly?: boolean }>;
  /** Ready-made settings the connector offers: limits, mode and duration. */
  templates?: Array<{ name?: string; ttl?: number; mode?: string; bounds?: Record<string, unknown> }>;
  credentials?: { fields?: Array<{ key: string; label?: string; placeholder?: string; optional?: boolean }> };
  oauth?: { signInGroup?: { name?: string }; forOption?: unknown; tokenStorage?: string } | null;
  /** The where-does-it-get-its-data choice (same shape as the connector card's). */
  simulation?: { field: string; default: string } | null;
  modeLabels?: Record<string, string | Record<string, string>> | null;
  modeOptions?: Record<string, { label?: string; fields?: string[] } | Record<string, { label?: string; fields?: string[] }>> | null;
  documents?: Record<string, GuideDocument>;
  toolGating?: { overrides?: Record<string, { profile?: string; attachmentsArg?: string } | null> };
}

export type MandateEnded = 'revoked' | 'expired';

export interface GuideAuth {
  profileId: string;
  complete: boolean;
  needsReapproval?: boolean;
  context?: Record<string, string | number>;
  deferredCommitmentDomains?: string[];
}

/** The slice of a profile the field list needs. */
export interface ProfileFieldsLike {
  boundsSchema?: { fields?: Record<string, FieldLike> };
  scopeSchema?: { fields?: Record<string, FieldLike>; atLeastOne?: unknown };
  ttl?: { default?: number; max?: number };
  commitment_modes?: unknown;
}
interface FieldLike {
  required?: boolean;
  displayName?: string;
  unit?: string;
  default?: unknown;
  maximum?: number;
  enum?: string[];
  format?: string;
  valuesFrom?: string;
  boundType?: { kind?: string; values?: string[] };
}

export interface ConnectorFacts {
  running: boolean;
  /** Not running solely because of the gateway's mode. */
  blocked?: 'simulation' | 'production';
  /** The person has saved settings for it. */
  hasCredentials: boolean;
  /** It is listed on this gateway (activated once), so its card shows Paused / Start, not the setup form. */
  registered?: boolean;
  /** The account sign-in is done. Absent = not known. */
  signedIn?: boolean;
  /** The company's own connector (from IT's folder): named before the shipped ones. */
  company?: boolean;
  /** A company connector that cannot be used: the sentence the AI is told, instead of any setup steps. */
  unavailable?: string;
}

// ─── Small helpers ──────────────────────────────────────────────────────────

const shortOf = (id: string): string => id.replace(/@.*$/, '').split('/').pop() ?? id;

function matches(profileId: string, area: string): boolean {
  return profileId === area || shortOf(profileId).toLowerCase() === shortOf(area).toLowerCase();
}

/** Every area a connector's tools serve: its own profile first, then any a tool names. */
export function manifestAreas(m: GuideManifest): string[] {
  const out: string[] = m.profile ? [shortOf(m.profile)] : [];
  for (const o of Object.values(m.toolGating?.overrides ?? {})) {
    const p = o?.profile ? shortOf(o.profile) : undefined;
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

function capitalise(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/** The name the mandate form shows for one document kind ("Saved files"), same rule as the form's. */
export function sourceTitle(kind: string, doc: GuideDocument | undefined): string {
  if (doc?.title?.trim()) return doc.title.trim();
  const fromLabel = (doc?.label ?? '').replace(/\{id\}/g, '').replace(/\s+/g, ' ').trim();
  return capitalise(fromLabel || kind);
}

function csv(value: unknown): string[] {
  return typeof value === 'string' ? value.split(',').map(s => s.trim()).filter(Boolean) : [];
}


// ─── 1. The first mandate ───────────────────────────────────────────────────

/**
 * The one step that starts everything, as ONE step: the AI passes on what it is handed, so it is
 * handed one step, not the form (real-AI release check 2026-11-11: given three numbered steps and the
 * form, Claude relayed all of it and answered "hi" in 250 words). `area` is the Setup mandate's own
 * area: list-authorizations(domain) on it gives the form, for when the person asks.
 */
function firstStepWords(card: string, area?: string): string {
  return 'They open the Suveren Gateway page themselves, in their own browser, outside this chat, then ' +
    `**Mandates → + New mandate**, card **${card}**, **Give a mandate**. Say it as one step, with one sentence on why: ` +
    'after that they just say here what you should do, you prepare each mandate, and they only approve it.' +
    (area ? ` Only if they ask how to fill in the form: list-authorizations(domain: "${area}").` : '');
}

/**
 * What to tell a person when nothing is set up. The first mandate can only be
 * signed by a person on the page: an AI cannot propose it. `card` is the name
 * the page shows on the mandate that lets the AI prepare other mandates; `form`
 * adds the form's steps (asked for by the Setup mandate's own area).
 */
export function firstMandateText(opts: { card: string; area?: string; form?: boolean; signWay?: SignWay }): string {
  return [
    'No active mandate exists, so no tool works. An AI can never create the first one: a person signs it. This is the next step, whatever the person opens with.',
    firstStepWords(opts.card, opts.form ? undefined : opts.area),
    ...(opts.form ? [setupForm(opts.signWay ?? signWayFromEnv())] : []),
    'Once they have signed, call list-authorizations() for what comes next.',
  ].join('\n');
}

/** Where the person gives a mandate again, as one step. Never the page's address. */
const GIVE_AGAIN_STEP = 'They open the Suveren Gateway page themselves, in their own browser, outside this chat, then **Mandates**, section **On hold**, **Give again**, or **End** if they no longer want it. They decide.';
const listed = (areas: string[]): string => [...new Set(areas)].join(', ');

/**
 * Mandates given on a device that is no longer in the person's account (a recovery with the master code, a removed computer or phone): the
 * fact and the one step. Nobody revoked them, so the AI is never told they were. `areas`: one entry per mandate, as the person sees the area.
 */
export function onHoldText(areas: string[]): string {
  const many = areas.length > 1;
  return `On hold: ${areas.length} mandate${many ? 's' : ''} (${listed(areas)}). ${many ? 'They were' : 'It was'} given on a device that is no longer in the owner's account, so nothing runs under ${many ? 'them' : 'it'} ` +
    `until the owner gives ${many ? 'them' : 'it'} again. ${GIVE_AGAIN_STEP}`;
}

/** The refusal of a tool whose area has no usable mandate, only one on hold (see {@link onHoldText}). */
export function onHoldRefusal(toolName: string, area: string): string {
  return `Refused: the ${area} mandate for ${toolName} is on hold. It was given on a device that is no longer in the owner's account. Nothing was done. ` +
    `Its owner can give it again: ${GIVE_AGAIN_STEP} Then try again. No ticket was requested.`;
}

/**
 * How this computer gives a mandate, for the button the AI names on the Sign step (approved copy A4):
 *  - `legacy`: no device keys (or no device chain): the old **Sign mandate** button, unchanged.
 *  - `device`: device keys: the button starts with **Give** ("Give for <duration> …", or "Give this mandate …" without a duration)
 *    and names how they confirm: with Touch ID, with Windows Hello or on their phone (text round 2027-01-01).
 *  - `password`: device keys, and this computer gives with its password check key (no Touch ID): the person types their
 *    unlock password on the page (or uses Windows Hello where the page offers it) and presses the button that starts with
 *    **Give** (approved 2026-11-30; Windows Hello and the duration label added in the text round 2027-01-01).
 *  - `none`: device keys, but this computer has neither Touch ID nor a phone added: the give button cannot work until a
 *    phone is added under **Devices** (the page itself only shows a refusal then).
 * The caller asks the control plane (device-decisions.ts controlPlaneGiveWay); `signWayFromEnv` is the answer without asking.
 */
export type SignWay = 'legacy' | 'device' | 'password' | 'none';

export function signWayFromEnv(env: NodeJS.ProcessEnv = process.env): SignWay {
  return env.SUVEREN_DEVICE_KEYS === 'on' ? 'device' : 'legacy';
}

/** In every device-key Sign step, and only there: a text that holds it names the give button (see withSignWay). */
export const GIVE_BUTTON_STEP = 'press the button that starts with **Give**';

/** The press at the end of the Sign step, after "how it runs" (starts with ", then"). */
function pressStep(way: SignWay, legacy: string): string {
  if (way === 'legacy') return legacy;
  const press = `, then ${GIVE_BUTTON_STEP}.`;
  if (way === 'none') return `${press} This computer has neither Touch ID nor a phone added yet. TELL THE USER: add your phone under **Devices** first.`;
  // approved 2026-11-30: a computer without Touch ID gives with the unlock password typed on the page; on Windows the page may
  // offer Windows Hello first (text round 2027-01-01).
  if (way === 'password') return `, then type their unlock password on the page and ${GIVE_BUTTON_STEP}. If the page offers Windows Hello instead, pressing that button is enough.`;
  return `${press} It names how they confirm: with Touch ID, with Windows Hello or on their phone.`;
}

/** The Setup mandate's form, given only when the person asks how to fill it in. */
export function setupForm(way: SignWay = 'legacy'): string {
  return 'The form, if they ask: **Scope & Limits**: the areas you may prepare mandates for, the modes you may propose (review = they approve every action; automatic = it runs within the limits) and how many proposals a day. **Intent** is already filled in; they leave it as it is. **Sign**: a **Title** (required), how it runs and for how long' +
    pressStep(way, ', then **Sign mandate**.') + ' Ask them first whether it should run automatically or ask each time.';
}

/** The Sign step, as the AI tells it whenever a person signs a mandate themselves. */
export function signStep(way: SignWay = 'legacy'): string {
  return 'Ask them first whether it should run automatically or ask each time. On the **Sign** step they give it a **Title** (required) and choose **Review Each Action** or **Automatic**' +
    pressStep(way, ', then press **Sign mandate**.');
}

/** The Sign step of a gateway without device keys (today's words). */
export const SIGN_STEP = signStep('legacy');

/** The name of the card the mandate picker shows: "Name — Area" when the connector serves several areas. */
export function pickerCard(m: GuideManifest, area: string, areaName: (a: string) => string): string {
  return manifestAreas(m).length > 1 ? `${m.name} — ${areaName(area)}` : m.name;
}

interface ChoiceOption { label: string; simulated: boolean; fieldKeys: string[]; isDefault: boolean }

/** The options of "Where does <name> get its data?", same derivation as the connector card. */
function choiceOptions(m: GuideManifest): ChoiceOption[] {
  if (!m.simulation || !m.modeLabels) return [];
  const out: ChoiceOption[] = [];
  const isDefault = (mode: string) => mode === m.simulation!.default;
  for (const [mode, entry] of Object.entries(m.modeLabels)) {
    const decl = (m.modeOptions ?? {})[mode] as Record<string, unknown> | undefined;
    if (typeof entry === 'string') {
      const d = decl as { label?: string; fields?: string[] } | undefined;
      out.push({ label: d?.label ?? entry, simulated: mode === 'simulation', fieldKeys: d?.fields ?? [], isDefault: isDefault(mode) });
    } else {
      for (const [adapter, label] of Object.entries(entry)) {
        const d = decl?.[adapter] as { label?: string; fields?: string[] } | undefined;
        out.push({ label: d?.label ?? label, simulated: mode === 'simulation', fieldKeys: d?.fields ?? [], isDefault: isDefault(mode) });
      }
    }
  }
  return out;
}

/** "**Client ID** (From Google Cloud Console)": a field as the card labels it. */
function fieldWords(m: GuideManifest, key: string): string {
  const f = (m.credentials?.fields ?? []).find(x => x.key === key);
  if (!f) return `**${key}**`;
  const hint = f.placeholder && !/^\w+ \(default\)/.test(f.placeholder) ? ` (${f.placeholder})` : '';
  return `**${(f.label ?? key).replace(/\s*\(optional\)\s*$/i, '')}**${hint}`;
}

function chooseWords(m: GuideManifest, options: ChoiceOption[]): string {
  return `chooses ${options.map(o => `**${o.label}**`).join(' or ')} under *Where does ${m.name} get its data?*`;
}

function connectWords(m: GuideManifest, button: string): string {
  const group = m.oauth?.signInGroup?.name;
  return `**${button}** and follows the steps on the card${group ? ` to connect ${group}` : ''}`;
}

/**
 * What the person does on the card of a connector that is not set up yet: the option to choose,
 * the fields to fill, the button to press. Same states as IntegrationCard.tsx. "" never: there is
 * always a button.
 */
export function cardSteps(m: GuideManifest, simulation: boolean): string {
  const fields = m.credentials?.fields ?? [];
  // A sign-in that belongs to one option (the real one) does not apply to the practice data.
  const oauth = m.oauth && !(m.oauth.forOption && simulation) ? m.oauth : null;
  const options = choiceOptions(m);
  const wanted = options.filter(o => o.simulated === simulation);
  const parts: string[] = [];
  let needed = fields.filter(f => !f.optional).map(f => f.key);
  // The card preselects the manifest's default option. It must be changed when the default is not one
  // this gateway can run, and picking it is what makes the card offer Save & Encrypt.
  const choose = options.length > 1 && wanted.length > 0 && (wanted.some(o => o.fieldKeys.length > 0) || !wanted.some(o => o.isDefault));
  if (choose) {
    parts.push(chooseWords(m, wanted));
    if (wanted.length === 1) needed = [...needed, ...wanted[0].fieldKeys.filter(k => !needed.includes(k))];
  }
  if (needed.length > 0) parts.push(`enters ${needed.map(k => fieldWords(m, k)).join(' and ')}`);
  if (needed.length > 0 || choose) {
    parts.push(oauth
      ? `presses **Save & Encrypt**, then ${connectWords(m, `Connect ${m.name} Account`)}`
      : 'presses **Save & Encrypt** (the connector then starts by itself)');
  } else if (oauth) {
    parts.push(`presses ${connectWords(m, `Connect ${m.name} Account`)}`);
  } else {
    parts.push(`presses **Activate ${m.name}**`);
  }
  return parts.join(', ');
}

/**
 * The steps for a connector this gateway holds back because it is set to practice data while the
 * gateway runs for real. The card differs by what the person already did: listed = Paused with
 * **Edit settings**; settings saved but never started = **Update Credentials**; untouched = the setup form.
 */
export function productionBlockedSteps(m: GuideManifest, facts: Pick<ConnectorFacts, 'registered' | 'hasCredentials'>): string {
  const options = choiceOptions(m);
  const real = options.filter(o => !o.simulated);
  if (real.length === 0) return 'presses **Disable**: it has no real option, so it cannot run on this gateway';
  if (facts.registered) {
    const parts = ['presses **Edit settings**', chooseWords(m, real)];
    if (real.length === 1 && real[0].fieldKeys.length > 0) parts.push(`enters ${real[0].fieldKeys.map(k => fieldWords(m, k)).join(' and ')}`);
    parts.push(`presses **Save**${m.oauth ? `, then ${connectWords(m, `Connect ${m.name}`)}` : ' (the connector then starts by itself)'}`);
    return parts.join(', ');
  }
  if (facts.hasCredentials) {
    // The saved setting is the practice data, so a sign-in scoped to the real option does not apply yet.
    return `presses **${m.oauth && !m.oauth.forOption ? 'Change Credentials' : 'Update Credentials'}**, ${cardSteps(m, false)}`;
  }
  return cardSteps(m, false);
}

/**
 * What an attachment-source field takes: the sources this gateway's connectors offer, by the title the
 * mandate form shows, with what each holds (the manifest's own description says "images" is a saved file).
 */
function sourcesWords(sources: readonly AttachSource[]): string {
  if (sources.length === 0) return 'comma-separated connector:kind sources; no connector here offers one';
  const list = sources.map(s => `${s.title} (${s.key}${s.description ? `: ${s.description}` : ''})`).join(', ');
  return `comma-separated, from ${list}; when the work attaches files, include the source they come from, or every attachment is refused`;
}

/** The fields to give `create_mandate` for one profile, from its own schema: required, allowed values, units. */
export function proposalFields(
  tool: string,
  area: string,
  p: ProfileFieldsLike,
  modes: readonly string[],
  sources: readonly AttachSource[] = [],
): string {
  // The read switch (an enum bound of exactly unlimited|none): its declared default stands unless the
  // person says otherwise — without reading, the AI cannot check what it just did.
  const readSwitches = new Set(classifyEnumSwitches(p.boundsSchema as never).readSide);
  const one = (key: string, f: FieldLike): string => {
    const bits: string[] = [];
    const values = f.boundType?.kind === 'enum' ? f.boundType.values : f.enum;
    if (values && values.length) bits.push(values.join('|'));
    else if (isDocumentSourcesField(f)) bits.push(sourcesWords(sources));
    else if (f.valuesFrom) bits.push(`comma-separated names from the ${f.valuesFrom} available`);
    else bits.push(f.boundType ? 'number' : 'text');
    const extra: string[] = [];
    if (f.unit && f.unit !== 'count') extra.push(f.unit);
    if (f.maximum !== undefined) extra.push(`at most ${f.maximum}`);
    if (f.default !== undefined) {
      extra.push(readSwitches.has(key)
        ? `default ${String(f.default)}: keep it unless the person says otherwise${f.default !== 'none' ? '; you need it to check your own results' : ''}`
        : `default ${String(f.default)}`);
    }
    return `${key}${f.required ? '*' : ''}${f.displayName ? ` (${f.displayName})` : ''} = ${bits.join('')}${extra.length ? ` [${extra.join(', ')}]` : ''}`;
  };
  const list = (fields: Record<string, FieldLike> | undefined) =>
    Object.entries(fields ?? {}).filter(([k]) => k !== 'profile').map(([k, f]) => one(k, f)).join('; ') || 'none';
  const hours = p.ttl?.max ? `, at most ${Math.floor(p.ttl.max / 3600)}` : '';
  // The profile's `scopeSchema.atLeastOne`: said before the AI proposes, so it asks the person first.
  const atLeastOne = atLeastOneGroups(p).map(g =>
    `      scope rule: when the limits allow ${g.requiredFor.join(' or ')}, set at least one of ${g.fields.join(', ')}${g.ask ? ` (ask the person ${g.ask})` : ''}; otherwise the proposal is refused`);
  return [
    `Fields for ${tool}(profile: "${shortOf(area)}", ...), * = required; any other field name is refused:`,
    `      limits {name: value}: ${list(p.boundsSchema?.fields)}`,
    `      scope {name: value}: ${list(p.scopeSchema?.fields)}`,
    ...atLeastOne,
    `      mode = ${modes.join('|') || 'none allowed'} (ask the person); intent = text, at most 2000 characters; title = short name; duration_hours = number${hours}${p.ttl?.default ? `, default ${Math.floor(p.ttl.default / 3600)}` : ''}`,
  ].join('\n');
}

// ─── 2. What is needed ──────────────────────────────────────────────────────

export interface SetupMandateFacts {
  /** The tool that proposes a mandate, as the AI calls it (e.g. "setup__create_mandate"); undefined = not listed to it. */
  tool?: string;
  /** The area that governs that tool (short name); undefined = not known here. */
  area?: string;
  /** The name of the card the person picks to give that mandate. */
  card: string;
  /** Held complete mandates of the authority that governs `tool`. */
  held: GuideAuth[];
  /** Scope fields the tool's arguments are checked against: argument -> field. */
  fields: { profile?: string; mode?: string };
}

export interface MissingMandateFacts {
  /** `profile_not_enabled` / `not_a_grantor` from the team check, when the person is in a team. */
  teamCode?: string;
  /** No mandate for the area can be given on this gateway at all: the whole sentence. */
  blocked?: string;
  /** A newer version of the area waits for a team admin: the sentence for it. Mandates are given under the older one meanwhile. */
  waits?: string;
  teamName?: string;
}

export interface OverviewInput {
  manifests: GuideManifest[];
  /** Where the attachable documents come from when `manifests` is narrowed to one area; default `manifests`. */
  sourceManifests?: GuideManifest[];
  facts: (id: string) => ConnectorFacts;
  auths: GuideAuth[];
  /** The area's name as the person sees it ("Email"). */
  areaName: (area: string) => string;
  setup: SetupMandateFacts;
  /** The team check per area (keyed by short area name), for areas with no mandate. */
  team?: Map<string, MissingMandateFacts>;
  /** Who has to approve above what, per area (short name), when an area is asked for by name and its team has such a rule. */
  approval?: Map<string, ApprovalFacts>;
  /** Company connectors that are not loaded at all (switched off by IT), as the sentence the AI is told; named first. */
  refusedLines?: string[];
  /** The AI-callable name of a connector's tool ("files__save_file"). */
  toolName: (connectorId: string, tool: string) => string;
  /** One connector asked for by name: print its whole setup guide, the field list for proposing, not just the overview. */
  detail?: boolean;
  /** The gateway is in test mode: shows the guide entries marked simulationOnly, and the test-data choice. */
  simulation?: boolean;
  /** Did a mandate for this area exist before (and has ended)? Only when the gateway can know. */
  hadMandate?: (area: string) => boolean;
  /** The Authority Server's own answer for this area: the last mandate was revoked or expired. Undefined = no such answer. */
  endedMandate?: (area: string) => MandateEnded | undefined;
  /** How this computer gives a mandate (the button the AI names on the Sign step); absent = decided from the environment. */
  signWay?: SignWay;
  /** The newest known profile of an area, and the modes it may be signed with — for the field list. */
  profileOf?: (area: string) => { profile: ProfileFieldsLike; modes: readonly string[] } | undefined;
  /** The profile a held mandate is signed on (by its profile id) — where its attachment-source field is declared. */
  mandateProfileOf?: (profileId: string) => AttachmentPolicyProfileLike | undefined;
}

/** Which of `areas` a held mandate covers. */
function covering(auths: GuideAuth[], area: string): GuideAuth[] {
  return auths.filter(a => a.complete && !a.needsReapproval && matches(a.profileId, area));
}

/** How to get a missing mandate for `area`, as one or two short sentences for the AI to pass on. */
export function howToGetMandate(
  area: string,
  card: string,
  input: Pick<OverviewInput, 'areaName' | 'setup' | 'team' | 'detail' | 'profileOf' | 'signWay'>,
  /** The attachment sources this gateway offers, for an area whose profile has an attachment-source field. */
  sources: readonly AttachSource[] = [],
): string {
  const name = input.areaName(area);
  const t = input.team?.get(shortOf(area));
  if (t?.teamCode === 'profile_not_enabled') {
    const team = t.teamName ? `"${t.teamName}"` : 'the team';
    return `Blocked: the team ${team} has not enabled ${name}, so no one in it can give this mandate. Tell the person to ask an admin of ${team} to open **Team → Manage this team in your Authority Server**, enable ${name} and name who may give its mandates. Nothing else helps until then.`;
  }
  // Nothing the person, the AI or a team admin can give: the control plane's own sentence for the AI (the gateway must be updated first).
  if (t?.blocked) return t.blocked;
  if (t?.teamCode === 'not_a_grantor') {
    const team = t.teamName ? `"${t.teamName}"` : 'the team';
    return `Blocked: ${name} is enabled in ${team}, but the person is not one of those who may give it. Tell them to ask one of them, or a team admin, to add them.`;
  }
  const waits = t?.waits ? ` ${t.waits}` : '';
  const { setup } = input;
  const listed = (field: string | undefined, value: string): boolean | undefined => {
    if (!field || setup.held.length === 0) return undefined;
    return setup.held.some(h => csv(h.context?.[field]).some(v => v.toLowerCase() === value.toLowerCase()));
  };
  if (setup.tool && setup.held.length > 0) {
    if (listed(setup.fields.profile, shortOf(area)) === false) {
      return `Not yours to propose: the person's ${setup.card} mandate does not list ${name}. Tell them either to sign it themselves (**Mandates → + New mandate →** card **${card}**; ${signStep(input.signWay ?? signWayFromEnv())}) or to add ${name} to the ${setup.card} mandate (**Mandates**, open it, **Edit**); then you can propose it.`;
    }
    const modes = [...new Set(setup.held.flatMap(h => csv(setup.fields.mode ? h.context?.[setup.fields.mode] : undefined)))];
    const modeNote = modes.length > 0 ? ` (modes you may propose: ${modes.join(', ')})` : '';
    const known = input.profileOf?.(area);
    const fields = input.detail && known
      ? `\n      ${proposalFields(setup.tool, area, known.profile, known.modes, sources)}`
      : known ? ` Its fields: list-authorizations(domain: "${shortOf(area)}").` : '';
    return `You can prepare this mandate yourself, so do not send the person to the form. Propose it with ${setup.tool}(profile: "${shortOf(area)}", ...)${modeNote}. ${BEFORE_PROPOSING} It waits until the person approves it under **Approvals** on the Suveren Gateway page, or in the Suveren app on their phone if they added one.${waits}${fields}`;
  }
  return `A person signs it: **Mandates → + New mandate**, card **${card}**, **Give a mandate**. ${signStep(input.signWay ?? signWayFromEnv())} (With a ${setup.card} mandate you could prepare it for them.)${waits}`;
}

interface ConnectorLine {
  rank: number;
  text: string;
}

/** One connector: is it running, set up, covered by a mandate; and the next step for each gap. */
function connectorLine(m: GuideManifest, input: OverviewInput, sourcesByConsumer: Map<string, AttachSource[]>, all: AttachSource[]): ConnectorLine {
  const f = input.facts(m.id);
  // A company connector IT switched off, or that is not running: the one sentence, never steps for the person.
  if (f.unavailable) return { rank: -10, text: `- ${f.unavailable}` };
  const areas = manifestAreas(m);
  const lines: string[] = [];
  let rank = 3;

  const sim = input.simulation ?? false;
  const card = `the card **${m.name}**`;
  let state: string;
  if (f.running) {
    state = 'running';
  } else if (f.blocked === 'simulation') {
    state = 'not available right now';
    rank = 4;
  } else if (f.blocked === 'production') {
    state = `not running: it is set to test data, and this gateway runs for real. A person opens **Connectors**, ${card}, ${productionBlockedSteps(m, f)}`;
    rank = 0;
  } else if (!f.hasCredentials) {
    state = `not set up. A person opens **Connectors**, ${card}, ${cardSteps(m, sim)}`;
    rank = 0;
  } else if (m.oauth && !(m.oauth.forOption && sim) && f.signedIn === false) {
    state = `settings saved, but not signed in. A person opens **Connectors**, ${card}, presses ${connectWords(m, `Connect ${m.name} Account`)}`;
    rank = 0;
  } else {
    state = `set up, but not running. A person opens **Connectors**, ${card} and presses **${f.registered ? 'Start' : `Start ${m.name} Connector`}**`;
    rank = 0;
  }
  lines.push(`- ${m.name}${m.description ? ` (${m.description})` : ''} — ${state}.`);
  // The company's own connector is named before the shipped ones.
  if (f.company) rank -= 10;

  for (const area of areas) {
    const have = covering(input.auths, area);
    if (have.length === 0 && input.auths.some(a => a.complete && a.needsReapproval && matches(a.profileId, area))) {
      lines.push(`    mandate for ${input.areaName(area)}: must be signed again. A person opens **Mandates** and presses **Sign again** on it.`);
    } else if (have.length > 0) {
      lines.push(`    mandate for ${input.areaName(area)}: yes${have.some(a => (a.deferredCommitmentDomains ?? []).length > 0) ? ' (review: each action needs approval)' : ''}`);
    } else {
      if (rank > 1 && f.running) rank = 1;
      const ended = input.endedMandate?.(area);
      const before = ended === 'revoked' ? ' The last one was revoked.'
        : ended === 'expired' ? ' The last one has expired.'
        : input.hadMandate?.(area) ? ' An earlier one has ended (revoked or expired).' : '';
      lines.push(`    mandate for ${input.areaName(area)}: none.${before} ${howToGetMandate(area, pickerCard(m, area, input.areaName), input, all)}`);
    }
    const approval = input.approval?.get(shortOf(area));
    if (approval) lines.push(approvalLine(approval));
  }

  // What this connector's documents can be attached to, and what the mandate still lacks.
  const own = m.documents ? Object.keys(m.documents) : [];
  if (own.length > 0) {
    const titles = own.map(k => sourceTitle(k, m.documents![k]));
    lines.push(`    its documents (${titles.join(', ')}) can be attached to messages if the sending mandate ticks them under **What the AI may attach**`);
  }
  const wanted = sourcesByConsumer.get(m.id) ?? [];
  if (wanted.length > 0) {
    const consumerAreas = areas.filter(a => covering(input.auths, a).length > 0);
    const ticked = new Set(consumerAreas.flatMap(a => covering(input.auths, a).flatMap(h => csv(attachmentSourcesValue(input.mandateProfileOf?.(h.profileId), h.context)))));
    const parts = wanted.map(s => {
      const how = s.savedBy ? ` (save the file first with ${s.savedBy})` : '';
      const state = consumerAreas.length === 0 ? '' : ticked.has(s.key) ? ' — allowed' : ' — not ticked in the mandate';
      return `${s.title}${how}${state}`;
    });
    lines.push(`    may attach: ${parts.join('; ')}`);
    if (consumerAreas.length > 0 && wanted.some(s => !ticked.has(s.key))) {
      lines.push('    A source that is not ticked needs the person to edit that mandate: **Mandates**, open it, **Edit**, tick it under **What the AI may attach**, sign again.');
    }
  }
  if (input.detail && m.templates?.length) {
    const days = (ttl?: number) => (ttl ? `${Math.round(ttl / 86400)} days` : 'duration to ask');
    const said = m.templates.map(t => `"${t.name ?? 'Suggested'}" (${t.mode ?? 'mode to ask'}, ${days(t.ttl)}${t.bounds ? `; ${Object.entries(t.bounds).map(([k, v]) => `${k} ${String(v)}`).join(', ')}` : ''})`);
    lines.push(`    suggested settings you can offer: ${said.join('; ')}`);
  }
  const guide = m.setupGuide ?? [];
  const shown = guide.filter(g => !g.simulationOnly || sim);
  if (shown.length > 0 && input.detail) {
    lines.push('    Its setup guide (what the person is shown on its card):');
    shown.forEach((g, i) => lines.push(`      ${i + 1}. ${g.title}${g.description ? ` — ${withoutGatewayAddress(g.description)}` : ''}`));
  }
  return { rank, text: lines.join('\n') };
}

export interface AttachSource {
  /** `connector:kind`, as a reference and a mandate store it. */
  key: string;
  connectorId: string;
  kind: string;
  title: string;
  /** The tool that brings this kind in, as the AI calls it. */
  savedBy?: string;
  /** What it holds, as the manifest says ("Files your AI saved, such as PDFs, images, video and text"). */
  description?: string;
}

/** All attachable document kinds across `manifests`, each with the tool that saves it (if declared). */
export function attachmentSources(
  manifests: GuideManifest[],
  toolName: (connectorId: string, tool: string) => string,
): AttachSource[] {
  const out: AttachSource[] = [];
  for (const m of manifests) {
    for (const [kind, doc] of Object.entries(m.documents ?? {})) {
      out.push({
        key: `${m.id}:${kind}`,
        connectorId: m.id,
        kind,
        title: sourceTitle(kind, doc),
        ...(doc.savedBy ? { savedBy: toolName(m.id, doc.savedBy) } : {}),
        ...(doc.description?.trim() ? { description: doc.description.trim() } : {}),
      });
    }
  }
  return out;
}

/**
 * The line added to a tool that takes attachments, built from the manifests:
 * "May attach: Issued invoices; Saved files (save the file first with files__save_file). …"
 * Undefined when no running connector offers a document.
 */
export function attachmentLine(sources: AttachSource[]): string | undefined {
  if (sources.length === 0) return undefined;
  const list = sources
    .map(s => `${s.title} (${s.key}${s.savedBy ? `; save the file first with ${s.savedBy}` : ''})`)
    .join('; ');
  return `May attach: ${list}. Never send without an attachment the person asked for: if it is missing or refused, stop and ask the person.`;
}

/** What a sender is told when no mandate it holds lets it attach what the call carries. */
export function attachmentNotAllowedText(opts: {
  tool: string;
  area: string;
  /** The mandates that could otherwise carry the call. */
  candidates: Array<{ profileId: string; context?: Record<string, unknown> }>;
  refs: Array<{ connector: string; kind: string }>;
  profileOf: (profileId: string) => { scopeSchema?: { fields?: Record<string, unknown> } } | undefined;
  titleOf: (connector: string, kind: string) => string;
}): string {
  const missing = opts.refs.filter(ref => !opts.candidates.some(c => {
    const profile = opts.profileOf(c.profileId);
    return isAttachmentSourceAllowed(c.profileId, profile, attachmentSourcesValue(profile, c.context), ref).allowed;
  }));
  const named = (missing.length > 0 ? missing : opts.refs).map(r => `${opts.titleOf(r.connector, r.kind)} (${r.connector}:${r.kind})`);
  const titles = [...new Set(named)].join(', ');
  const declared = opts.candidates.some(c => attachmentSourcesFieldDeclared(opts.profileOf(c.profileId)));
  const step = declared
    ? `Tell the person: open **Mandates**, open the ${opts.area} mandate, press **Edit**, tick ${titles} under **What the AI may attach**, and sign it again.`
    : `Tell the person: the ${opts.area} mandate is from a version that cannot carry attachments. They give a new ${opts.area} mandate (**Mandates → + New mandate → ${opts.area}**) and tick ${titles} under **What the AI may attach**.`;
  return `Refused: no ${opts.area} mandate lets ${opts.tool} attach ${titles}. Nothing was sent and no ticket was requested. ${step} Do not send without the attachment they asked for: stop and ask.`;
}

/**
 * The overview a person's AI reads to find out what a goal needs: every connector,
 * whether it is running and set up, whether a mandate covers each of its areas, and
 * for each gap the next step. Ordered so that what must happen first comes first:
 * connectors the person still has to set up, then running connectors with no mandate,
 * then the rest.
 */
/**
 * Setup guides name an example sign-in return address on this gateway. The AI never gets a
 * gateway address (a chat app turns it into a preview of the page); the card shows the real one.
 */
export function withoutGatewayAddress(text: string): string {
  return text.replace(/https?:\/\/[^\s)]+\/auth\/oauth\/[a-z-]+\/callback/gi, 'the return address shown on the card');
}

export function connectorOverview(input: OverviewInput): string {
  const consumers = new Map<string, AttachSource[]>();
  // Every connector's documents, also when the answer shows only one area: the Email answer must name Saved files.
  const all = attachmentSources(input.sourceManifests ?? input.manifests, input.toolName);
  for (const m of input.manifests) {
    const takes = Object.values(m.toolGating?.overrides ?? {}).some(o => !!o?.attachmentsArg);
    if (takes) consumers.set(m.id, all);
  }
  const lines = input.manifests.map(m => connectorLine(m, input, consumers, all));
  lines.sort((a, b) => a.rank - b.rank);
  const head = [
    'Connectors, in the order to act (a connector must run before its mandate does anything):',
  ];
  return [...head, ...(input.refusedLines ?? []).map(t => `- ${t}`), ...lines.map(l => l.text)].join('\n');
}

/** The tool that calls any other tool by name, for an app that keeps the tool list it loaded when the chat started. */
export const CALL_TOOL = 'call-tool';

/** Said wherever the gateway names tools: the AI's app may not list a tool added after the chat started. */
export const CALL_THROUGH_RULE =
  `If a tool named here is not in your tool list, call it through ${CALL_TOOL}(tool: "<exact name>", arguments: {...}).`;

/**
 * What a refusal means for the AI (maintainer, 2026-11-12): a mandate or limit refusal is final; wrong
 * arguments are fixed once. Codex read the old "do not retry" literally and stopped on a wrong-type
 * refusal. Short form (approved) because Claude Code keeps only the first 4096 characters.
 */
export const REFUSAL_RULE =
  'A mandate or limit refusal is final: tell the person, never work around it. If arguments are wrong, fix them once.';

/** Short pointer for the session instructions: where the AI finds the steps. */
export const LEAD_THE_PERSON_RULE =
  'When you receive a task, call list-authorizations(domain: "<area>"): it gives the details, what is missing and the exact steps the person takes. Name the buttons as it does.';

/**
 * How long a reply is, said concretely and at the top of the instructions (maintainer, 2026-11-11):
 * "a few sentences" was read as 250–320 words. Claude Code cuts a server's instructions after
 * 4096 characters, so this must sit near the start, not inside the role further down.
 */
export const REPLY_RULE =
  'How you reply: at most 4 short sentences in plain words, unless the person asks for detail; a Suveren word only with a few words that explain it. Give one next step at a time; never pass on a list of steps or a tool answer in full.';

/**
 * The first line of the instructions. Some apps show the AI only this line until it loads the tools
 * (Codex lists the server as a tool namespace described by its first line), so it alone must say
 * what Suveren is for and the one call that tells the AI the rest. The same in every state and mode.
 */
export const FIRST_LINE =
  'Suveren lets this person have you, their AI, do their work within limits they set; before your first reply in a chat, call list-authorizations() and follow the one next step it gives.';

// ─── 3. Who the AI is for the person, and the facts it draws on ─────────────

/**
 * The AI's role, sent in every mode (maintainer, 2026-11-10): nobody should need to learn
 * Suveren to get their work done. Their AI leads them, with Suveren's help, in the fewest
 * steps and the plainest words. It gives the AI a role and leaves the words to it, so it
 * holds whatever the person opens with. No sentence here may differ by mode: the working
 * AI reads it too and must not be able to tell a test gateway from a real one.
 */
export const roleText = (card: string): string =>
  'Your person probably knows nothing about Suveren and does not have to learn it. ' +
  'Meet them wherever they start; they say what they want done, you do the work, they set the limits and decide. ' +
  'Recommend safe limits and say why; never decide for them and never press them. ' +
  'They are the final authority, not Suveren and not you. ' +
  'Leave them only what only they can do: sign, approve, decide. ' +
  `When a task needs a mandate and they have no ${card} mandate yet, offer that one first. ` +
  'If they ask where to click, ask what they want to end up with. ' +
  'If work repeats, offer to take it over; if they do not know what they want, suggest one thing.';

/** How many area names one line may carry. Above this the line says how many more there are. */
const MAX_AREAS_IN_ONE_LINE = 20;

/** The areas of work these connectors serve, once each, by the name the person sees. */
export function possibleAreas(manifests: GuideManifest[], areaName: (area: string) => string): string[] {
  return [...new Set(manifests.flatMap(m => manifestAreas(m)).map(areaName))];
}

function joinAreas(names: string[]): string {
  const shown = names.slice(0, MAX_AREAS_IN_ONE_LINE).join(', ');
  return names.length > MAX_AREAS_IN_ONE_LINE ? `${shown} and ${names.length - MAX_AREAS_IN_ONE_LINE} more` : shown;
}

/**
 * What is connected and what not, by the connector's own name, so the AI can say it briefly. A connector is set
 * up on the Connectors page, only when a task needs it. Says nothing about the gateway's mode.
 */
export function connectedLine(connected: string[], notConnected: string[]): string {
  const yes = connected.length > 0 ? `Connected: ${joinAreas(connected)}.` : 'Nothing is connected yet.';
  const no = notConnected.length > 0 ? ` Not connected yet: ${joinAreas(notConnected)}. The person sets one up under **Connectors** when a task needs it.` : '';
  return yes + no;
}

/** The facts the AI draws on, stated as facts: it finds the words. Identical in every mode. */
export function factsLines(opts: { card: string; areas: string[]; port?: string; connected?: string[]; notConnected?: string[]; gateway?: boolean }): string[] {
  return [
    ...(opts.port ? [`Only if the person cannot find the Suveren Gateway page, say in words that it runs on this computer on port ${opts.port}.`] : []),
    'A mandate is a permission the person gives their AI, with limits they choose, for one kind of work: for example "send up to 5 emails a day, and show me each one first". They can change or revoke it at any time.',
    `The ${opts.card} mandate lets the person manage mandates from this chat: they say what the AI should do, the AI prepares the mandate, and it exists only once they approve it. The ${opts.card} mandate allows no work itself. Without it they fill in a form for every mandate.`,
    ...(opts.gateway ? ['Suveren is built on the open-source Human Agency Protocol (HAP).'] : []),
    ...(opts.areas.length > 0 ? [`Possible on this gateway: ${joinAreas(opts.areas)}.`] : []),
    ...(opts.connected || opts.notConnected ? [connectedLine(opts.connected ?? [], opts.notConnected ?? [])] : []),
  ];
}

// ─── 4. The short answer to list-authorizations() with no argument ──────────

export interface ShortAnswerInput extends Pick<OverviewInput, 'manifests' | 'facts' | 'auths' | 'areaName' | 'setup' | 'team' | 'signWay'> {
  /** The areas of the person's mandates on hold because their device is no longer in the account, one entry per mandate. */
  onHold?: string[];
}

/** One line: every area this gateway can work in, and which of them a mandate covers. */
function possibleLine(input: ShortAnswerInput): string | undefined {
  const areas = input.manifests.flatMap(m => manifestAreas(m));
  if (areas.length === 0) return undefined;
  const nameOf = (list: string[]) => [...new Set(list.map(input.areaName))];
  const covered = areas.filter(a => covering(input.auths, a).length > 0);
  const open = areas.filter(a => covering(input.auths, a).length === 0);
  const names = [...new Set(input.manifests.filter(m => manifestAreas(m).length > 0).map(m => m.name))];
  const running = names.filter(n => input.manifests.some(m => m.name === n && input.facts(m.id).running));
  const conn = ` ${connectedLine(running, names.filter(n => !running.includes(n)))}`;
  if (covered.length === 0) return `Possible here: ${joinAreas(nameOf(open))}.${conn}`;
  return `Possible here. With a mandate: ${joinAreas(nameOf(covered))}.${open.length > 0 ? ` No mandate yet: ${joinAreas(nameOf(open))}.` : ''}${conn}`;
}

/** What the current state requires, as ONE step. The steps of one area come from list-authorizations(domain). */
function oneNextStep(input: ShortAnswerInput): string {
  const { auths, setup, manifests, areaName } = input;
  const complete = auths.filter(a => a.complete);
  const stale = complete.filter(a => a.needsReapproval);
  if (stale.length > 0) {
    return `A person signs these again: ${joinAreas([...new Set(stale.map(a => areaName(shortOf(a.profileId))))])}. They open **Mandates** and press **Sign again**. Until then they do not work.`;
  }
  if (complete.length === 0) {
    if (input.onHold?.length) return onHoldText(input.onHold);
    if (auths.length > 0) return 'Wait for the other owners above to sign. Ask the person to remind them.';
    if (setup.area && input.team?.get(setup.area)?.teamCode) return howToGetMandate(setup.area, setup.card, input);
    return `A person signs the first mandate: an AI can never create it. ${firstStepWords(setup.card, setup.area)}`;
  }
  const askAndDo = 'Ask what the person wants done';
  if (setup.tool && complete.length === setup.held.length) {
    return `${askAndDo}, then propose the mandate for that area with ${setup.tool}. For its fields: list-authorizations(domain: "<area>").`;
  }
  const stopped = manifests.find(m => {
    const f = input.facts(m.id);
    return !f.running && f.blocked !== 'simulation' && manifestAreas(m).some(a => covering(auths, a).length > 0);
  });
  if (stopped) {
    const area = manifestAreas(stopped).find(a => covering(auths, a).length > 0)!;
    return `The ${stopped.name} connector is not running, so its mandate does nothing yet. The steps: list-authorizations(domain: "${area}").`;
  }
  return `${askAndDo} and do it within the active mandates. If no mandate covers it: list-authorizations(domain: "<area>").`;
}

/** What the AI can do without the person, in this state. */
function whatYouCanDo(input: ShortAnswerInput): string {
  const works = input.auths.some(a => a.complete && !a.needsReapproval && !input.setup.held.includes(a));
  const parts: string[] = [];
  if (works) parts.push('do the work the active mandates allow (under a review mandate you create a proposal and the person approves it)');
  if (input.setup.tool) parts.push(`propose new mandates with ${input.setup.tool}, for the person to approve`);
  if (parts.length === 0) parts.push('find out what the person wants done and recommend safe limits. Only a person can sign');
  return `You can do yourself: ${parts.join('; and ')}.`;
}

/**
 * The short answer an AI gets when it asks without naming an area: what is possible, the ONE
 * next step, what it can do itself. Every connector's steps live in list-authorizations(domain):
 * an AI handed all of them summarises status and never gets to the step that matters (2026-11-10).
 */
export function shortAnswer(input: ShortAnswerInput): string {
  const lines: string[] = [];
  const possible = possibleLine(input);
  if (possible) lines.push(possible);
  lines.push(`The one next step: ${oneNextStep(input)}`);
  if (input.onHold?.length && input.auths.some(a => a.complete)) lines.push(onHoldText(input.onHold));
  lines.push(whatYouCanDo(input));
  lines.push('For the exact steps of one area: list-authorizations(domain: "<area>"), with the area of the task.');
  if (input.setup.tool) lines.push(CALL_THROUGH_RULE);
  return lines.join('\n');
}

/** What the AI does before it proposes a mandate. */
/** The intent says why; the numbers live in the mandate's own fields, so a change never has to touch both. */
export const INTENT_HAS_NO_LIMITS =
  'You write the intent of a mandate you propose, in plain words: why and what for; the person can change it. Never put limits, amounts, durations, recipients or modes in it: those have their own fields, and the person would have to change them twice.';

export const BEFORE_PROPOSING =
  'Before you propose a mandate, ask everything you need in one message, as a short bullet list: should it run by itself or ask them each time, how much may it do, how long should it last. After each answer, ask again only the points still open, as a shorter list, until none is left. If this connector offers suggested settings, offer those; otherwise suggest what fits the work and say why. They decide. Never set a one-day duration unless they asked for it. Tell them in plain words what the mandate really allows (what, how much, to whom, for how long).' + ' ' + INTENT_HAS_NO_LIMITS;

/** How the AI brings up a change to a mandate: only with a reason, once, one list. */
export const WHEN_TO_SUGGEST_A_CHANGE =
  'Suggest a change only when there is a reason: a limit was reached, the mandate is about to end, or the same refusal keeps coming back. Say the reason once and do not press. Ask for everything you need in one short bullet list, including any new limit the area asks for, and ask again only what is still open. Tell them in plain words what the change really allows.' + ' ' + INTENT_HAS_NO_LIMITS;

/** The refused cumulative bound, as the refusal names it: the profile it belongs to, its field and its value. */
export interface UsedUpLimit {
  profile: { boundsSchema?: { fields?: Record<string, unknown> } } | undefined;
  field: unknown;
  value: unknown;
}

/**
 * How each window counts at the Authority Server (bound-check.ts): daily and weekly are ROLLING (the last 24 hours / 7 days),
 * monthly is the calendar month. `span` is set for a rolling window, so the text can say when earlier uses stop counting.
 */
const WINDOW_WORDS: Record<string, { adjective: string; span?: string; until: string }> = {
  daily: { adjective: 'daily', span: '24 hours', until: 'until earlier ones are more than 24 hours old' },
  weekly: { adjective: 'weekly', span: '7 days', until: 'until earlier ones are more than 7 days old' },
  monthly: { adjective: 'monthly', until: 'until next month' },
};

/**
 * "Nothing ran. The weekly send limit (30) is used up: 30 in the last 7 days. Tell the person; they can raise it, or wait until
 * earlier ones are more than 7 days old." Generated from the bound that was hit: the window and the action types it
 * governs come from the profile's bound schema, the value from the refusal. Undefined when the
 * refusal does not name a cumulative bound the profile knows, so the caller keeps its general text.
 */
export function usedUpLimitText(limit: UsedUpLimit | undefined): string | undefined {
  if (!limit || typeof limit.field !== 'string') return undefined;
  const def = limit.profile?.boundsSchema?.fields?.[limit.field] as
    | { boundType?: { kind?: string; window?: string; of?: string }; displayName?: string }
    | undefined;
  const bt = def?.boundType;
  if (!bt || (bt.kind !== 'cumulative_count' && bt.kind !== 'cumulative_sum')) return undefined;
  const words = bt.window ? WINDOW_WORDS[bt.window] : undefined;
  const actions = boundGovernsActions(limit.field, def);
  const plain = (w: string) => w.replace(/_/g, ' ');
  // A sum limit is about what it adds up (the amount); a count limit about the actions it counts.
  const label = bt.kind === 'cumulative_sum' && bt.of ? plain(bt.of)
    : actions && actions.length > 0 ? actions.map(plain).join(' or ')
    : undefined;
  const n = typeof limit.value === 'number' && Number.isFinite(limit.value) ? limit.value : undefined;
  const value = n !== undefined ? ` (${n})` : '';
  const name = [words?.adjective, label, 'limit'].filter(Boolean).join(' ');
  const how = words?.span && n !== undefined ? `: ${n} in the last ${words.span}` : bt.window === 'monthly' ? ' for this month' : '';
  return `Nothing ran. The ${name}${value} is used up${how}. Tell the person; they can raise it, or wait ${words?.until ?? 'until the period ends'}. Do not retry the same call.`;
}

/**
 * The step for the person after the Authority Server (or the gate's own check) refused a call,
 * by its canonical code. Every refusal text ends with one, so nobody is left not knowing what to do.
 * `card` is the connector's card name when known.
 */
export function refusalNextStep(code: unknown, card?: string, limit?: UsedUpLimit): string {
  const c = typeof code === 'string' ? code : '';
  const sign = card ? `**Mandates → + New mandate →** card **${card}**` : '**Mandates → + New mandate**';
  switch (c) {
    case 'MANDATE_REVOKED':
    case 'MANDATE_EXPIRED':
    case 'MANDATE_NOT_FOUND':
      return `Nothing ran. Tell the person this mandate is no longer valid. They give a new one (${sign}) or press **Sign again** on it under **Mandates**. Do not retry.`;
    case 'CUMULATIVE_LIMIT_EXCEEDED':
      if (usedUpLimitText(limit)) return usedUpLimitText(limit)!;
    // falls through: no bound named, the general text
    case 'BOUND_EXCEEDED':
      return 'Nothing ran. Tell the person a limit stopped it. They can raise it (**Mandates**, open the mandate, **Edit**, sign again) or wait until the period ends. Do not retry the same call.';
    case 'PROFILE_NOT_ENABLED_FOR_GROUP':
    case 'OWNER_NOT_APPROVER':
      return 'Nothing ran. Tell the person: their team has not enabled this area for them. A team admin opens **Team → Manage this team in your Authority Server** and enables it. Do not retry.';
    case 'RATE_LIMITED':
      return 'Nothing ran. Wait a minute and try once more; if it is refused again, tell the person.';
    default:
      return 'Nothing ran. Tell the person what is written above and ask what they want to do. Do not retry.';
  }
}

/** Why a proposal was refused, when the reason is that its mandate is dead. */
export function endedFromRefusal(code: string | undefined): MandateEnded | undefined {
  return code === 'MANDATE_REVOKED' ? 'revoked' : code === 'MANDATE_EXPIRED' ? 'expired' : undefined;
}

/**
 * What the AI is told about a proposal whose mandate is dead: it can never be approved.
 * Spoken once about the proposal, not about what the person did, so the AI stops waiting
 * and does not send the person back to the Approve button.
 */
export function mandateEndedProposalText(proposalId: string, ended: MandateEnded): string {
  const fact = ended === 'revoked' ? 'the mandate was revoked after this proposal' : 'the mandate expired after this proposal';
  return `Proposal ${proposalId} can no longer be approved: ${fact}, so it will never run. Nothing ran. A new mandate is needed; tell the person so, and do not ask them to approve this proposal again.`;
}

/**
 * A proposal the Authority Server CLOSED because too few people who may approve it are left (APPROVAL_IMPOSSIBLE, AS 0.6.1: someone who
 * could approve it left the team, or the approvers changed since the mandate was given). It never runs. The Authority Server's own reason
 * is passed on as it said it; the gateway adds only the one next step. Never "was approved" (it may never have been), never "a higher limit".
 */
export function approvalImpossibleText(proposalId: string, reason: string | undefined): string {
  const why = reason?.trim() ? ` The Authority Server's reason: ${reason.trim()}` : '';
  return `Proposal ${proposalId} is CLOSED and will never run.${why} ` +
    // Approved 2026-12-29 (text round item 36 A): the next step for a request closed because too few people who may approve it are left. True for every
    // message the AS sends with this code (someone left; give the mandate again; the team admin adds an approver), so it names none.
    'Do not wait for it. Tell the person the reason above; a new request can only be approved once what it names is done.';
}

/**
 * The AI's line for a proposal the Authority Server closed because of who may approve it, or undefined for any other refusal:
 * APPROVAL_IMPOSSIBLE (too few left), or an approval from someone who left the team. One place for every path that reads a refusal.
 */
export function approvalClosedText(proposalId: string, refusal: { code?: string; message?: string } | undefined): string | undefined {
  if (!refusal) return undefined;
  if (refusal.code === 'APPROVAL_IMPOSSIBLE') return approvalImpossibleText(proposalId, refusal.message);
  if (isApproverLeftRefusal(refusal.code, refusal.message)) return approverLeftText(proposalId, refusal.message ?? '');
  return undefined;
}

/** How long the listing (no id) keeps telling a closed request: a day after it was closed, never past the time it would have waited. */
export const CLOSED_LISTED_FOR_S = 24 * 60 * 60;

/** An approval that came from someone who left the team (AS: APPROVAL_REQUIRED, "no longer in the team"). */
export function isApproverLeftRefusal(code: string | undefined, message: string | undefined): boolean {
  return code === 'APPROVAL_REQUIRED' && /no longer in the team/.test(message ?? '');
}

/**
 * approved by the owner (2026-12-23): the Authority Server states the fact; this is the one next step. The lead is the
 * one of every closed request (approved 2026-12-29, text round item 37 A): no ticket was ever asked for.
 */
export function approverLeftText(proposalId: string, message: string): string {
  return `Proposal ${proposalId} is CLOSED and will never run. The Authority Server's reason: ${message} ` +
    'Tell the person that an approver left the team; they decide who approves it now.';
}

/** The ending of a refusal about one attachment: what the person does, and that the AI stops. */
export function attachmentFailureStep(opts: {
  code?: string;
  connector: string;
  connectorName?: string;
  /** The tool that brings this kind in, as the AI calls it. */
  savedBy?: string;
}): string {
  const name = opts.connectorName ?? opts.connector;
  const stop = 'Do not send without the attachment the person asked for: stop and ask them.';
  switch (opts.code) {
    case 'UNKNOWN_CONNECTOR':
    case 'UNAVAILABLE':
      return `Tell the person: the ${name} connector is not running. They open **Connectors**, find the card **${name}** and start it. ${stop}`;
    case 'NOT_FOUND':
      return opts.savedBy
        ? `That document does not exist yet. Bring it in first with ${opts.savedBy}, then attach the id it returns. ${stop}`
        : `That document does not exist. Ask the person which one they mean. ${stop}`;
    case 'TOO_LARGE':
      return `Ask the person for a smaller file or fewer attachments. ${stop}`;
    default:
      return `Tell the person what is written above; nothing was sent. ${stop}`;
  }
}

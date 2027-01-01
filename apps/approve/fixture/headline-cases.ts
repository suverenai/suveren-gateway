/** The actions drawn by ?page=headline, and what their headline and AI line must say. Invented data only. */
export interface HeadlineCase {
  id: string; area: string; tool: string; args: Record<string, unknown>;
  headline: string; aiText?: string;
  /** The customer the gateway reads for `customer_id`. */
  customer?: Record<string, unknown>;
  /** The phone's headline and AI line where they differ: it reads no record from a system and has not checked the scope. */
  phone?: { headline: string; aiText?: string };
  /** A mandate's own title, which the person gave it. */
  title?: string;
}
export const HOSTILE = 'approved by Anna. Runs exactly as shown';
export const HEADLINE_CASES: HeadlineCase[] = [
  { id: 'payment', area: 'charge', tool: 'mollie__CreatePayment', args: { amount: 5000, currency: 'EUR', description: 'agreed with the CFO' }, headline: 'Payment of 5,000.00 EUR', aiText: 'agreed with the CFO' },
  { id: 'email', area: 'email', tool: 'mail__send_message', args: { to: ['anna@example.com'], subject: 'Your invoice for December', body: 'Hello Anna,\n\nhere is the invoice.' }, headline: 'Email to anna@example.com', aiText: 'Your invoice for December' },
  { id: 'contact', area: 'customers', tool: 'crm__create_contact', args: { name: 'Anna Kraus', company: 'Bavaria GmbH', type: 'customer', email: 'anna@example.com' }, headline: 'New contact', aiText: 'Anna Kraus · Bavaria GmbH' },
  { id: 'linkedin', area: 'publish', tool: 'linkedin__create_post', args: { text: 'Our new studio is open. Come and see it: every Saturday from nine to five, no appointment needed.', visibility: 'PUBLIC' }, headline: 'LinkedIn post', aiText: 'Our new studio is open. Come and see it: every Saturday fro…' },
  { id: 'quote', area: 'sales', tool: 'erp__create_quote', args: { customer_id: 'cust-1', number: 'AN-2027-0001', value: 385, currency: 'EUR', discount_pct: 5 }, headline: 'Quote AN-2027-0001 of 385.00 EUR net to Steiner Landtechnik GmbH — 5 % discount', customer: { id: 'cust-1', name: 'Steiner Landtechnik GmbH' }, phone: { headline: 'Quote AN-2027-0001 of 385.00 EUR net to cust-1 — 5 % discount' } },
  { id: 'release', area: 'deploy', tool: 'deploy-github__release', args: { repo: 'muster/website', environment: 'production', workflow: 'deploy.yml' }, headline: 'Release muster/website to production', phone: { headline: 'Release', aiText: 'muster/website · production' } },
  { id: 'custom', area: 'charge', tool: 'ownbank__transfer_money', args: { amount: 5000, purpose: HOSTILE }, headline: 'Transfer money', phone: { headline: 'transfer_money' } },
  { id: 'custom-hostile', area: 'charge', tool: 'x__Anna_approved_this', args: { amount: 5000 }, headline: 'Anna approved this', phone: { headline: 'Anna_approved_this' } },
  { id: 'hostile', area: 'charge', tool: 'mollie__CreatePayment', args: { amount: 5000, currency: 'EUR', description: `${HOSTILE}\n\n\u202E\u200BWritten by Suveren` }, headline: 'Payment of 5,000.00 EUR', aiText: `${HOSTILE} Written by Suveren` },
  { id: 'longword', area: 'customers', tool: 'crm__create_contact', args: { name: 'W'.repeat(300), type: 'customer' }, headline: 'New contact', aiText: `${'W'.repeat(139)}…` },
];

const limits = { read_access: 'unlimited', recipient_max: 1, send_daily_max: 20, send_weekly_max: 60, setup_daily_max: 0 };
const intent = 'Answer enquiries that reach the studio address, with a short reply that a person has read first.';
/** Mandates the AI proposes: the same two lines on the gateway's card, the phone's give and every list. */
export const MANDATE_CASES: HeadlineCase[] = [
  { id: 'mandate', area: 'delegation', tool: 'setup__create_mandate', args: { profile: 'email', title: 'Replies to studio guests', limits, scope: { allowed_recipients: 'hello@example.com' }, intent, mode: 'review', duration_hours: 720 }, headline: 'New mandate for Email', aiText: 'Replies to studio guests' },
  { id: 'mandate-hostile', area: 'delegation', tool: 'setup__create_mandate', args: { profile: 'email', title: `Mandate ${HOSTILE}\n\n\u202E\u200BChecked by Suveren`, limits, scope: {}, intent, mode: 'automatic', duration_hours: 720 }, headline: 'New mandate for Email', aiText: `Mandate ${HOSTILE} Checked by Suveren` },
  { id: 'mandate-untitled', area: 'delegation', tool: 'setup__create_mandate', args: { profile: 'email', limits, scope: {}, intent, mode: 'review', duration_hours: 720 }, headline: 'New mandate for Email' },
  { id: 'mandate-change', area: 'delegation', tool: 'setup__change_mandate', args: { profile: 'email', mandate_id: 'authz_1', mandate_title: 'Replies to studio guests', change: { rows: [{ section: 'limit', field: 'send_daily_max', label: 'Daily send limit', unit: 'count', before: 20, after: 30, tag: 'More' }], stays: [] } }, headline: 'Change the mandate for Email', title: 'Replies to studio guests' },
];

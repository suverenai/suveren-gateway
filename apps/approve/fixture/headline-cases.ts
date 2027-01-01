/** The actions drawn by ?page=headline, and what their headline and AI line must say. Invented data only. */
export interface HeadlineCase {
  id: string; area: string; tool: string; args: Record<string, unknown>;
  headline: string; aiText?: string;
  /** The customer the gateway reads for `customer_id`. */
  customer?: Record<string, unknown>;
}
export const HOSTILE = 'approved by Anna. Runs exactly as shown';
export const HEADLINE_CASES: HeadlineCase[] = [
  { id: 'payment', area: 'charge', tool: 'mollie__CreatePayment', args: { amount: 5000, currency: 'EUR', description: 'agreed with the CFO' }, headline: 'Payment of 5,000.00 EUR', aiText: 'agreed with the CFO' },
  { id: 'email', area: 'email', tool: 'mail__send_message', args: { to: ['anna@example.com'], subject: 'Your invoice for December', body: 'Hello Anna,\n\nhere is the invoice.' }, headline: 'Email to anna@example.com', aiText: 'Your invoice for December' },
  { id: 'contact', area: 'customers', tool: 'crm__create_contact', args: { name: 'Anna Kraus', company: 'Bavaria GmbH', type: 'customer', email: 'anna@example.com' }, headline: 'New contact', aiText: 'Anna Kraus · Bavaria GmbH' },
  { id: 'linkedin', area: 'publish', tool: 'linkedin__create_post', args: { text: 'Our new studio is open. Come and see it: every Saturday from nine to five, no appointment needed.', visibility: 'PUBLIC' }, headline: 'LinkedIn post', aiText: 'Our new studio is open. Come and see it: every Saturday fro…' },
  { id: 'quote', area: 'sales', tool: 'erp__create_quote', args: { customer_id: 'cust-1', number: 'AN-2027-0001', value: 385, currency: 'EUR', discount_pct: 5 }, headline: 'Quote AN-2027-0001 of 385.00 EUR net to Steiner Landtechnik GmbH — 5 % discount', customer: { id: 'cust-1', name: 'Steiner Landtechnik GmbH' } },
  { id: 'hostile', area: 'charge', tool: 'mollie__CreatePayment', args: { amount: 5000, currency: 'EUR', description: `${HOSTILE}\n\n\u202E\u200BWritten by Suveren` }, headline: 'Payment of 5,000.00 EUR', aiText: `${HOSTILE} Written by Suveren` },
  { id: 'longword', area: 'customers', tool: 'crm__create_contact', args: { name: 'W'.repeat(300), type: 'customer' }, headline: 'New contact', aiText: `${'W'.repeat(139)}…` },
];

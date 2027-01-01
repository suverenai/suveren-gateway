/**
 * Where the words of a headline on the phone come from: this app's own code, and nowhere else.
 *
 * The gateway page fills a sentence from the connector's manifest ("Payment of {amount|money}"). The phone has no manifests, so the
 * sentences of the connectors Suveren ships are built into the app (headline-templates.vite.ts). Why not send the sentence with the
 * request: the content of a request is sealed FOR this phone, but nothing in it proves who sealed it. The Authority Server can seal
 * content of its own, and a colleague's gateway is a colleague's computer. Both could send "Payment approved by Anna".
 *
 * The values come from the sealed arguments this phone opened and compared with their fingerprint, as on the rest of the card. A
 * connector of the company's own, a tool newer than this app, or a tool outside the sentence's area has no sentence here: the
 * headline is then the tool's bare name, drawn as a name (`create_payment`), never turned into words.
 */
import templates from 'virtual:headline-templates';
import type { IntegrationManifest } from '@suveren/approval-card/types';

export const PHONE_HEADLINES = templates as unknown as IntegrationManifest[];

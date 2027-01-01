/**
 * A second device of a person, for the tests of "the device left the account": added and removed with root-signed entries that hap-core
 * verifies, with its own platform-style check key. (The MCP server's tests have the same in test/helpers/device-people.ts.)
 */
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import * as dk from '@hap/core/device-keys';

export interface ChainOwner { did: string; rootSeed: Uint8Array; entries: dk.ChainEntry[] }
export interface SecondDevice { keyId: string; priv: Uint8Array; check: KeyObject }

/** A platform check: ECDSA P-256 over the 32 digest bytes of a `sha256:` hash, DER. */
export function checkOver(priv: KeyObject, hash: string): { signature: string } {
  return { signature: sign('sha256', Buffer.from(hash.slice('sha256:'.length), 'hex'), { key: priv, dsaEncoding: 'der' }).toString('base64url') };
}

async function append(p: ChainOwner, e: dk.ChainEntry): Promise<void> {
  await dk.verifyChain({ expectedRootDid: p.did, entries: [...p.entries, e] });
  p.entries = [...p.entries, e];
}

export async function addSecondDevice(p: ChainOwner, label: string): Promise<SecondDevice> {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const checkPub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
  const priv = new Uint8Array(randomBytes(32));
  const pub = await dk.ed25519PublicKey(priv);
  const device = await dk.buildDeviceRecord({ sign_pub: dk.b64uEncode(pub), read_pub: dk.b64uEncode(new Uint8Array(randomBytes(32))), kind: 'gateway', label, keystore: 'software', check: { type: 'platform', pub: checkPub } }, pub);
  const e = dk.buildEntry({ root_did: p.did, seq: p.entries.length, prev: await dk.entryHash(p.entries.at(-1)!), op: 'add', created_at: Math.floor(Date.now() / 1000), signer: 'root', device });
  e.sigs.push(await dk.signEntry(e, 'root', p.rootSeed), await dk.signEntry(e, device.key_id, priv));
  e.checks.push({ by: device.key_id, check: checkOver(privateKey, await dk.entryHash(e)) });
  await append(p, e);
  return { keyId: device.key_id, priv, check: privateKey };
}

export async function removeSecondDevice(p: ChainOwner, keyId: string): Promise<void> {
  const e = dk.buildEntry({ root_did: p.did, seq: p.entries.length, prev: await dk.entryHash(p.entries.at(-1)!), op: 'remove', created_at: Math.floor(Date.now() / 1000), signer: 'root', target: keyId });
  e.sigs.push(await dk.signEntry(e, 'root', p.rootSeed));
  await append(p, e);
}

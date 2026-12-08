import crypto from 'node:crypto';
import type {
  PasskeyAuthenticationCredential,
  PasskeyRegistrationCredential,
} from '@pocketagent/protocol';

/**
 * PA-225: Pure-Node ES256 (ECDSA P-256) WebAuthn test authenticator.
 *
 * Produces genuine, cryptographically valid W3C WebAuthn `fmt: "none"`
 * attestation objects and signed assertions that `@simplewebauthn/server`
 * verifies for real, while exposing direct knobs to fabricate negative test
 * cases (wrong origin, wrong RP ID, missing UV flag, counter regression,
 * tampered signature, replayed challenge).
 */

function encodeCborBstr(buf: Buffer): Buffer {
  if (buf.length < 24) {
    return Buffer.concat([Buffer.from([0x40 | buf.length]), buf]);
  }
  if (buf.length < 256) {
    return Buffer.concat([Buffer.from([0x58, buf.length]), buf]);
  }
  const hdr = Buffer.alloc(3);
  hdr[0] = 0x59;
  hdr.writeUInt16BE(buf.length, 1);
  return Buffer.concat([hdr, buf]);
}

function encodeCborText(str: string): Buffer {
  const bytes = Buffer.from(str, 'utf8');
  if (bytes.length < 24) {
    return Buffer.concat([Buffer.from([0x60 | bytes.length]), bytes]);
  }
  return Buffer.concat([Buffer.from([0x78, bytes.length]), bytes]);
}

/** Encode a P-256 EC2 public key into a 77-byte COSE_Key CBOR map. */
function encodeCoseEc2PublicKey(publicKey: crypto.KeyObject): Buffer {
  const jwk = publicKey.export({ format: 'jwk' });
  if (!jwk.x || !jwk.y) throw new Error('Expected EC P-256 JWK with x and y coordinates');
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  return Buffer.concat([
    Buffer.from([
      0xa5, // map(5)
      0x01, 0x02, // 1 (kty): 2 (EC2)
      0x03, 0x26, // 3 (alg): -7 (ES256)
      0x20, 0x01, // -1 (crv): 1 (P-256)
      0x21, // -2 (x)
    ]),
    encodeCborBstr(x),
    Buffer.from([0x22]), // -3 (y)
    encodeCborBstr(y),
  ]);
}

/** Encode `{ fmt: "none", attStmt: {}, authData: <bstr> }` as CBOR. */
function encodeNoneAttestationObject(authData: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([0xa3]), // map(3)
    encodeCborText('fmt'),
    encodeCborText('none'),
    encodeCborText('attStmt'),
    Buffer.from([0xa0]), // map(0)
    encodeCborText('authData'),
    encodeCborBstr(authData),
  ]);
}

export interface FakePasskeyCredential {
  readonly credentialId: string;
  readonly credentialIdBytes: Buffer;
  readonly rpId: string;
  readonly origin: string;
  counter: number;
  readonly transports: string[];
  createRegistration(opts: {
    challenge: string;
    origin?: string;
    rpId?: string;
    up?: boolean;
    uv?: boolean;
    be?: boolean;
    bs?: boolean;
    counter?: number;
  }): PasskeyRegistrationCredential;
  createAssertion(opts: {
    challenge: string;
    origin?: string;
    rpId?: string;
    up?: boolean;
    uv?: boolean;
    be?: boolean;
    bs?: boolean;
    counter?: number;
    tamperSignature?: boolean;
    credentialIdOverride?: string;
  }): PasskeyAuthenticationCredential;
}

export function createFakePasskey(opts: {
  rpId: string;
  origin: string;
  initialCounter?: number;
  transports?: string[];
}): FakePasskeyCredential {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const cosePublicKey = encodeCoseEc2PublicKey(publicKey);
  const credentialIdBytes = crypto.randomBytes(32);
  const credentialId = credentialIdBytes.toString('base64url');
  const transports = opts.transports ?? ['internal'];

  const credential: FakePasskeyCredential = {
    credentialId,
    credentialIdBytes,
    rpId: opts.rpId,
    origin: opts.origin,
    counter: opts.initialCounter ?? 0,
    transports,

    createRegistration(input) {
      const rpId = input.rpId ?? opts.rpId;
      const origin = input.origin ?? opts.origin;
      const up = input.up ?? true;
      const uv = input.uv ?? true;
      const be = input.be ?? false;
      const bs = input.bs ?? false;
      const counter = input.counter ?? credential.counter;
      credential.counter = counter;

      const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
      const flags =
        (up ? 0x01 : 0) |
        (uv ? 0x04 : 0) |
        (be ? 0x08 : 0) |
        (bs ? 0x10 : 0) |
        0x40; // AT (attestedCredentialData included)
      const signCount = Buffer.alloc(4);
      signCount.writeUInt32BE(counter, 0);
      const aaguid = Buffer.alloc(16, 0);
      const credIdLen = Buffer.alloc(2);
      credIdLen.writeUInt16BE(credentialIdBytes.length, 0);

      const authData = Buffer.concat([
        rpIdHash,
        Buffer.from([flags]),
        signCount,
        aaguid,
        credIdLen,
        credentialIdBytes,
        cosePublicKey,
      ]);
      const attestationObject = encodeNoneAttestationObject(authData);
      const clientDataJSON = Buffer.from(
        JSON.stringify({
          type: 'webauthn.create',
          challenge: input.challenge,
          origin,
          crossOrigin: false,
        }),
        'utf8',
      );

      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: clientDataJSON.toString('base64url'),
          attestationObject: attestationObject.toString('base64url'),
          transports,
        },
        authenticatorAttachment: 'platform',
        clientExtensionResults: {},
      };
    },

    createAssertion(input) {
      const rpId = input.rpId ?? opts.rpId;
      const origin = input.origin ?? opts.origin;
      const up = input.up ?? true;
      const uv = input.uv ?? true;
      const be = input.be ?? false;
      const bs = input.bs ?? false;
      const counter = input.counter ?? credential.counter;
      credential.counter = counter;

      const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
      const flags =
        (up ? 0x01 : 0) |
        (uv ? 0x04 : 0) |
        (be ? 0x08 : 0) |
        (bs ? 0x10 : 0);
      const signCount = Buffer.alloc(4);
      signCount.writeUInt32BE(counter, 0);

      const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), signCount]);
      const clientDataJSON = Buffer.from(
        JSON.stringify({
          type: 'webauthn.get',
          challenge: input.challenge,
          origin,
          crossOrigin: false,
        }),
        'utf8',
      );
      const clientDataHash = crypto.createHash('sha256').update(clientDataJSON).digest();
      const signature = Buffer.from(
        crypto.sign('sha256', Buffer.concat([authData, clientDataHash]), privateKey),
      );
      if (input.tamperSignature && signature.length > 4) {
        signature[signature.length - 1] = signature[signature.length - 1]! ^ 0xff;
      }

      const id = input.credentialIdOverride ?? credentialId;
      return {
        id,
        rawId: id,
        type: 'public-key',
        response: {
          clientDataJSON: clientDataJSON.toString('base64url'),
          authenticatorData: authData.toString('base64url'),
          signature: signature.toString('base64url'),
        },
        authenticatorAttachment: 'platform',
        clientExtensionResults: {},
      };
    },
  };

  return credential;
}

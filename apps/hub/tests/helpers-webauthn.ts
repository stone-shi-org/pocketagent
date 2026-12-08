import crypto from 'node:crypto';
import type {
  PasskeyAuthenticationCredential,
  PasskeyRegistrationCredential,
} from '@pocketagent/protocol';

function encodeCborBstr(buf: Buffer): Buffer {
  if (buf.length < 24) return Buffer.concat([Buffer.from([0x40 | buf.length]), buf]);
  if (buf.length < 256) return Buffer.concat([Buffer.from([0x58, buf.length]), buf]);
  const hdr = Buffer.alloc(3);
  hdr[0] = 0x59;
  hdr.writeUInt16BE(buf.length, 1);
  return Buffer.concat([hdr, buf]);
}

function encodeCborText(str: string): Buffer {
  const bytes = Buffer.from(str, 'utf8');
  if (bytes.length < 24) return Buffer.concat([Buffer.from([0x60 | bytes.length]), bytes]);
  return Buffer.concat([Buffer.from([0x78, bytes.length]), bytes]);
}

function encodeCoseEc2PublicKey(publicKey: crypto.KeyObject): Buffer {
  const jwk = publicKey.export({ format: 'jwk' });
  if (!jwk.x || !jwk.y) throw new Error('Expected EC P-256 JWK with x and y coordinates');
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  return Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]),
    encodeCborBstr(x),
    Buffer.from([0x22]),
    encodeCborBstr(y),
  ]);
}

function encodeNoneAttestationObject(authData: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([0xa3]),
    encodeCborText('fmt'),
    encodeCborText('none'),
    encodeCborText('attStmt'),
    Buffer.from([0xa0]),
    encodeCborText('authData'),
    encodeCborBstr(authData),
  ]);
}

export function createFakeHubPasskey(opts: {
  rpId: string;
  origin: string;
  initialCounter?: number;
}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const cosePublicKey = encodeCoseEc2PublicKey(publicKey);
  const credentialIdBytes = crypto.randomBytes(32);
  const credentialId = credentialIdBytes.toString('base64url');
  let counter = opts.initialCounter ?? 0;

  return {
    credentialId,
    createRegistration(input: {
      challenge: string;
      origin?: string;
      rpId?: string;
      uv?: boolean;
      counter?: number;
    }): PasskeyRegistrationCredential {
      const rpId = input.rpId ?? opts.rpId;
      const origin = input.origin ?? opts.origin;
      const uv = input.uv ?? true;
      counter = input.counter ?? counter;

      const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
      const flags = 0x01 | (uv ? 0x04 : 0) | 0x40;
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
        JSON.stringify({ type: 'webauthn.create', challenge: input.challenge, origin, crossOrigin: false }),
        'utf8',
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: clientDataJSON.toString('base64url'),
          attestationObject: attestationObject.toString('base64url'),
          transports: ['internal'],
        },
        authenticatorAttachment: 'platform',
        clientExtensionResults: {},
      };
    },

    createAssertion(input: {
      challenge: string;
      origin?: string;
      rpId?: string;
      uv?: boolean;
      counter?: number;
    }): PasskeyAuthenticationCredential {
      const rpId = input.rpId ?? opts.rpId;
      const origin = input.origin ?? opts.origin;
      const uv = input.uv ?? true;
      counter = input.counter ?? counter;

      const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
      const flags = 0x01 | (uv ? 0x04 : 0);
      const signCount = Buffer.alloc(4);
      signCount.writeUInt32BE(counter, 0);
      const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), signCount]);
      const clientDataJSON = Buffer.from(
        JSON.stringify({ type: 'webauthn.get', challenge: input.challenge, origin, crossOrigin: false }),
        'utf8',
      );
      const clientDataHash = crypto.createHash('sha256').update(clientDataJSON).digest();
      const signature = Buffer.from(
        crypto.sign('sha256', Buffer.concat([authData, clientDataHash]), privateKey),
      );
      return {
        id: credentialId,
        rawId: credentialId,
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
}

import { z } from 'zod';

/**
 * PA-225: Passkey (WebAuthn) wire contracts.
 *
 * Kept separate from `@simplewebauthn/*` because `packages/protocol` is the
 * shared wire-shape package with zero crypto or browser dependencies; the
 * server-side WebAuthn verification lives in `packages/node-kit/src/passkeys.ts`
 * so `apps/server` and `apps/hub` share one implementation.
 *
 * Notice what is absent from `PasskeySummary`: the raw COSE public key and the
 * full credential id. Only `credentialIdPrefix` is exposed to the list UI and
 * audit logs, matching `HubCredentialSummary.tokenPrefix` and
 * `McpClientTokenSummary.tokenPrefix`.
 */

export const PASSKEY_CREDENTIAL_ID_PREFIX_LENGTH = 12;
export const PASSKEY_LABEL_MAX_LENGTH = 80;

export const PasskeyDeviceType = z.enum(['singleDevice', 'multiDevice']);
export type PasskeyDeviceType = z.infer<typeof PasskeyDeviceType>;

export const PasskeySummary = z.object({
  id: z.string(),
  label: z.string(),
  /** First characters of the base64url credential id, for UI and audit matching. */
  credentialIdPrefix: z.string(),
  /** Hostname (WebAuthn RP ID) this passkey is bound to. */
  rpId: z.string(),
  transports: z.array(z.string()),
  deviceType: PasskeyDeviceType,
  backedUp: z.boolean(),
  createdAt: z.number().int(),
  lastUsedAt: z.number().int().nullable(),
});
export type PasskeySummary = z.infer<typeof PasskeySummary>;

export const PasskeyListResponse = z.object({
  passkeys: z.array(PasskeySummary),
});
export type PasskeyListResponse = z.infer<typeof PasskeyListResponse>;

export const PasskeyRegisterStartRequest = z.object({
  label: z.string().trim().min(1, 'A passkey name is required.').max(PASSKEY_LABEL_MAX_LENGTH),
});
export type PasskeyRegisterStartRequest = z.infer<typeof PasskeyRegisterStartRequest>;

export const PasskeyRegisterStartResponse = z.object({
  challengeId: z.string(),
  /** PublicKeyCredentialCreationOptionsJSON produced by @simplewebauthn/server. */
  options: z.record(z.unknown()),
});
export type PasskeyRegisterStartResponse = z.infer<typeof PasskeyRegisterStartResponse>;

export const PasskeyRegistrationCredential = z.object({
  id: z.string().min(1).max(1024),
  rawId: z.string().min(1).max(1024),
  type: z.literal('public-key'),
  response: z.object({
    clientDataJSON: z.string().min(1).max(8192),
    attestationObject: z.string().min(1).max(32768),
    transports: z.array(z.string().max(32)).max(16).optional(),
    authenticatorData: z.string().max(32768).optional(),
    publicKeyAlgorithm: z.number().int().optional(),
    publicKey: z.string().max(8192).optional(),
  }),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: z.record(z.unknown()).default({}),
});
export type PasskeyRegistrationCredential = z.infer<typeof PasskeyRegistrationCredential>;

export const PasskeyRegisterVerifyRequest = z.object({
  challengeId: z.string().min(1).max(128),
  label: z.string().trim().min(1, 'A passkey name is required.').max(PASSKEY_LABEL_MAX_LENGTH),
  response: PasskeyRegistrationCredential,
});
export type PasskeyRegisterVerifyRequest = z.infer<typeof PasskeyRegisterVerifyRequest>;

export const PasskeyRegisterVerifyResponse = z.object({
  passkey: PasskeySummary,
});
export type PasskeyRegisterVerifyResponse = z.infer<typeof PasskeyRegisterVerifyResponse>;

export const PasskeyLoginStartRequest = z.object({
  /**
   * True when starting background conditional UI (autofill). Per WebAuthn
   * Level 3, conditional mediation sends an empty `allowCredentials` list so
   * the browser offers discoverable credentials for this RP ID.
   */
  conditional: z.boolean().optional(),
});
export type PasskeyLoginStartRequest = z.infer<typeof PasskeyLoginStartRequest>;

export const PasskeyLoginStartResponse = z.object({
  challengeId: z.string(),
  /** PublicKeyCredentialRequestOptionsJSON produced by @simplewebauthn/server. */
  options: z.record(z.unknown()),
});
export type PasskeyLoginStartResponse = z.infer<typeof PasskeyLoginStartResponse>;

export const PasskeyAuthenticationCredential = z.object({
  id: z.string().min(1).max(1024),
  rawId: z.string().min(1).max(1024),
  type: z.literal('public-key'),
  response: z.object({
    clientDataJSON: z.string().min(1).max(8192),
    authenticatorData: z.string().min(1).max(32768),
    signature: z.string().min(1).max(4096),
    userHandle: z.string().max(1024).nullable().optional(),
  }),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: z.record(z.unknown()).default({}),
});
export type PasskeyAuthenticationCredential = z.infer<typeof PasskeyAuthenticationCredential>;

export const PasskeyLoginVerifyRequest = z.object({
  challengeId: z.string().min(1).max(128),
  response: PasskeyAuthenticationCredential,
});
export type PasskeyLoginVerifyRequest = z.infer<typeof PasskeyLoginVerifyRequest>;

export const UpdatePasskeyRequest = z.object({
  label: z.string().trim().min(1, 'A passkey name is required.').max(PASSKEY_LABEL_MAX_LENGTH),
});
export type UpdatePasskeyRequest = z.infer<typeof UpdatePasskeyRequest>;

export const UpdatePasskeyResponse = z.object({
  passkey: PasskeySummary,
});
export type UpdatePasskeyResponse = z.infer<typeof UpdatePasskeyResponse>;

export const DeletePasskeyResponse = z.object({
  ok: z.literal(true),
});
export type DeletePasskeyResponse = z.infer<typeof DeletePasskeyResponse>;

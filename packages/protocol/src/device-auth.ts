import { z } from 'zod';

/**
 * PA-224: Device approval ("sign in with another device") and active login
 * session management wire contracts.
 *
 * Notice what is absent from `AuthSessionSummary`: the raw session cookie value
 * (`auth_sessions.id` / `hub_sessions.id`). `id` is a one-way SHA-256 derived
 * opaque identifier so listing sessions never leaks any other browser's live
 * HttpOnly cookie, and `idPrefix` matches what the server writes in audit logs.
 */

export const AUTH_SESSION_ID_PREFIX_LENGTH = 12;
export const DEVICE_CODE_LENGTH = 8;

export const DeviceAuthStartResponse = z.object({
  /** Short human-typeable code (`XXXX-XXXX`) shown on the new device. */
  userCode: z.string(),
  /** High-entropy secret held in memory only by the initiating browser to poll for approval. */
  deviceSecret: z.string(),
  /** Epoch ms when this pending sign-in request expires. */
  expiresAt: z.number().int(),
  /** Suggested polling interval in ms. */
  pollIntervalMs: z.number().int().positive(),
});
export type DeviceAuthStartResponse = z.infer<typeof DeviceAuthStartResponse>;

export const DeviceAuthPollRequest = z.object({
  deviceSecret: z.string().min(1).max(256),
});
export type DeviceAuthPollRequest = z.infer<typeof DeviceAuthPollRequest>;

export const DeviceAuthPollResponse = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('pending'),
    expiresAt: z.number().int(),
  }),
  z.object({
    status: z.literal('approved'),
    ok: z.literal(true),
    expiresAt: z.number().int(),
  }),
  z.object({
    status: z.literal('expired'),
  }),
  z.object({
    status: z.literal('denied'),
  }),
]);
export type DeviceAuthPollResponse = z.infer<typeof DeviceAuthPollResponse>;

export const DeviceAuthLookupRequest = z.object({
  userCode: z.string().trim().min(1, 'Enter the code shown on the other device.').max(32),
});
export type DeviceAuthLookupRequest = z.infer<typeof DeviceAuthLookupRequest>;

export const DeviceAuthPendingInfo = z.object({
  /** Formatted `XXXX-XXXX` code. */
  userCode: z.string(),
  /** User-Agent reported by the requesting browser, if any. */
  userAgent: z.string().nullable(),
  /** IP address of the requesting device (respecting trustProxy). */
  ip: z.string(),
  /** Epoch ms when the requesting device initiated the flow. */
  createdAt: z.number().int(),
  /** Epoch ms when the request expires. */
  expiresAt: z.number().int(),
});
export type DeviceAuthPendingInfo = z.infer<typeof DeviceAuthPendingInfo>;

export const DeviceAuthLookupResponse = z.object({
  request: DeviceAuthPendingInfo,
});
export type DeviceAuthLookupResponse = z.infer<typeof DeviceAuthLookupResponse>;

export const DeviceAuthApproveRequest = z.object({
  userCode: z.string().trim().min(1, 'Enter the code shown on the other device.').max(32),
});
export type DeviceAuthApproveRequest = z.infer<typeof DeviceAuthApproveRequest>;

export const DeviceAuthApproveResponse = z.object({
  ok: z.literal(true),
  userAgent: z.string().nullable(),
  ip: z.string(),
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
});
export type DeviceAuthApproveResponse = z.infer<typeof DeviceAuthApproveResponse>;

export const DeviceAuthDenyRequest = z.object({
  userCode: z.string().trim().min(1, 'Enter the code shown on the other device.').max(32),
});
export type DeviceAuthDenyRequest = z.infer<typeof DeviceAuthDenyRequest>;

export const DeviceAuthDenyResponse = z.object({
  ok: z.literal(true),
});
export type DeviceAuthDenyResponse = z.infer<typeof DeviceAuthDenyResponse>;

export const AuthSessionSummary = z.object({
  /** Non-reversible opaque session identifier (derived via SHA-256 of the raw session id). */
  id: z.string(),
  /** Short prefix for UI and audit log matching. */
  idPrefix: z.string(),
  /** User-Agent captured when the session was created. */
  userAgent: z.string().nullable(),
  createdAt: z.number().int(),
  lastSeenAt: z.number().int(),
  expiresAt: z.number().int(),
  /** True when this row represents the caller's own current browser session. */
  current: z.boolean(),
});
export type AuthSessionSummary = z.infer<typeof AuthSessionSummary>;

export const AuthSessionListResponse = z.object({
  sessions: z.array(AuthSessionSummary),
});
export type AuthSessionListResponse = z.infer<typeof AuthSessionListResponse>;

export const RevokeAuthSessionResponse = z.object({
  ok: z.literal(true),
  /** True when the caller signed out their own current browser session. */
  revokedCurrent: z.boolean(),
});
export type RevokeAuthSessionResponse = z.infer<typeof RevokeAuthSessionResponse>;

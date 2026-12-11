import { z } from 'zod';

/**
 * Bounded frontend crash/error reporting schemas.
 *
 * Designed to capture React ErrorBoundary crashes, uncaught window errors,
 * unhandled promise rejections, and stale-chunk dynamic import failures from
 * both desktop and mobile (iOS Safari) browsers so operators can inspect why
 * a page went blank or failed after a deployment.
 */

export const CLIENT_ERROR_MAX_BATCH_EVENTS = 25;
export const CLIENT_ERROR_MAX_BATCH_BYTES = 64 * 1024;
export const CLIENT_ERROR_RETENTION_DAYS = 30;
export const CLIENT_ERROR_MAX_ROWS = 2000;
export const CLIENT_ERROR_DEFAULT_LIST_LIMIT = 100;
export const CLIENT_ERROR_MAX_LIST_LIMIT = 500;

export const ClientErrorKind = z.enum([
  'react_error',
  'window_error',
  'unhandled_rejection',
  'chunk_load_error',
]);
export type ClientErrorKind = z.infer<typeof ClientErrorKind>;

export const ClientErrorDevice = z.enum(['desktop', 'mobile', 'unknown']);
export type ClientErrorDevice = z.infer<typeof ClientErrorDevice>;

export const ClientErrorExtraValue = z.union([
  z.string().max(500),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

export const ClientErrorReportInput = z.object({
  ts: z.number().int().nonnegative(),
  kind: ClientErrorKind,
  message: z.string().min(1).max(2000),
  name: z.string().max(200).nullable().optional(),
  stack: z.string().max(16_000).nullable().optional(),
  componentStack: z.string().max(16_000).nullable().optional(),
  boundary: z.string().max(160).nullable().optional(),
  route: z.string().max(500).nullable().optional(),
  appVersion: z.string().max(120).nullable().optional(),
  userAgent: z.string().max(500).nullable().optional(),
  device: ClientErrorDevice.optional().default('unknown'),
  viewport: z.string().max(64).nullable().optional(),
  source: z.string().max(500).nullable().optional(),
  extra: z
    .record(z.string().max(64), ClientErrorExtraValue)
    .refine((rec) => Object.keys(rec).length <= 20, {
      message: 'At most 20 extra keys are allowed.',
    })
    .optional(),
});
export type ClientErrorReportInput = z.infer<typeof ClientErrorReportInput>;

export const ClientErrorBatchRequest = z.object({
  events: z.array(ClientErrorReportInput).min(1).max(CLIENT_ERROR_MAX_BATCH_EVENTS),
});
export type ClientErrorBatchRequest = z.infer<typeof ClientErrorBatchRequest>;

export const ClientErrorBatchResponse = z.object({
  recorded: z.number().int().nonnegative(),
});
export type ClientErrorBatchResponse = z.infer<typeof ClientErrorBatchResponse>;

export const ClientErrorRecord = z.object({
  id: z.string(),
  ts: z.number().int(),
  receivedAt: z.number().int(),
  kind: ClientErrorKind,
  message: z.string(),
  name: z.string().nullable(),
  stack: z.string().nullable(),
  componentStack: z.string().nullable(),
  boundary: z.string().nullable(),
  route: z.string().nullable(),
  appVersion: z.string().nullable(),
  userAgent: z.string().nullable(),
  device: ClientErrorDevice,
  viewport: z.string().nullable(),
  source: z.string().nullable(),
  extra: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .nullable(),
  sessionPrefix: z.string().nullable(),
});
export type ClientErrorRecord = z.infer<typeof ClientErrorRecord>;

export const ClientErrorListResponse = z.object({
  errors: z.array(ClientErrorRecord),
  total: z.number().int().nonnegative(),
});
export type ClientErrorListResponse = z.infer<typeof ClientErrorListResponse>;

export const ClearClientErrorsResponse = z.object({
  deleted: z.number().int().nonnegative(),
});
export type ClearClientErrorsResponse = z.infer<typeof ClearClientErrorsResponse>;

import { z } from 'zod';
import { SessionTransport } from './agent-events.js';
import { AgentSetupState } from './agent-install.js';
import { HostCapabilityDesktopControl } from './desktop.js';

/**
 * PA-133: per-backend capability card (`GET /api/capabilities` and the
 * `get_capabilities` MCP tool).
 *
 * Versioned separately from `PROTOCOL_VERSION` so the Hub can recognise an
 * older card shape when probing a mixed fleet without rejecting the host as
 * protocol-incompatible.
 */
export const CAPABILITIES_VERSION = 1;

/**
 * Fixed list of notable executables a backend probes for on disk.
 *
 * The browser and MCP callers never supply an executable name or path to
 * probe, and the card never returns resolved file paths or `PATH` — only which
 * entries from this closed enum exist in `executableSearchDirs`.
 */
export const NOTABLE_EXECUTABLES = [
  'xcodebuild',
  'swift',
  'xcrun',
  'playwright-cli',
  'docker',
  'git',
  'node',
  'python3',
  'cargo',
  'go',
  'libreoffice',
] as const;

export const NotableExecutable = z.enum(NOTABLE_EXECUTABLES);
export type NotableExecutable = z.infer<typeof NotableExecutable>;

/**
 * Executables that are meaningful only on macOS (`darwin`) and are never
 * probed or reported on Linux or other platforms, even if a shim with that
 * name exists on disk.
 */
export const DARWIN_ONLY_EXECUTABLES: ReadonlySet<NotableExecutable> = new Set<NotableExecutable>([
  'xcodebuild',
  'xcrun',
]);

/**
 * Operator-declared tag slug on a host capability card (e.g. `ios-signing`,
 * `gpu`, `photo-archive`).
 */
export const HOST_CAPABILITY_TAG_PATTERN = /^[a-z0-9](?:[a-z0-9-_]{0,38}[a-z0-9])?$/;

export const HostCapabilityTag = z.string().regex(HOST_CAPABILITY_TAG_PATTERN, {
  message: 'Tags must be 1–40 lowercase letters, digits, hyphens or underscores.',
});
export type HostCapabilityTag = z.infer<typeof HostCapabilityTag>;

export const HostCapabilityAgent = z.object({
  id: z.string(),
  displayName: z.string(),
  available: z.boolean(),
  setupState: AgentSetupState,
  setupDetail: z.string().nullable(),
  transports: z.array(SessionTransport),
  structured: z.boolean(),
});
export type HostCapabilityAgent = z.infer<typeof HostCapabilityAgent>;

export const HostCapabilityProject = z.object({
  path: z.string(),
  name: z.string(),
  label: z.string(),
  gitRemoteUrl: z.string().nullable(),
});
export type HostCapabilityProject = z.infer<typeof HostCapabilityProject>;

export const HostCapabilityPocketAgent = z.object({
  id: z.string(),
  name: z.string(),
  defaultModelId: z.string().nullable(),
  identityPrompt: z.string().nullable(),
  enabledTools: z.array(z.string()),
  skills: z.array(z.string()),
});
export type HostCapabilityPocketAgent = z.infer<typeof HostCapabilityPocketAgent>;

export const HOST_CAPABILITY_GPU_VENDORS = ['nvidia', 'amd', 'apple', 'intel', 'other'] as const;
export const HostCapabilityGpuVendor = z.enum(HOST_CAPABILITY_GPU_VENDORS);
export type HostCapabilityGpuVendor = z.infer<typeof HostCapabilityGpuVendor>;

export const HOST_CAPABILITY_GPU_SOURCES = ['proc', 'sysfs', 'smi'] as const;
export const HostCapabilityGpuSource = z.enum(HOST_CAPABILITY_GPU_SOURCES);
export type HostCapabilityGpuSource = z.infer<typeof HostCapabilityGpuSource>;

export const HostCapabilityGpu = z.object({
  vendor: HostCapabilityGpuVendor,
  model: z.string(),
  vramBytes: z.number().int().nonnegative().nullable(),
  source: HostCapabilityGpuSource,
});
export type HostCapabilityGpu = z.infer<typeof HostCapabilityGpu>;

export const HostCapabilityCpu = z.object({
  model: z.string(),
  threads: z.number().int().positive(),
  limitThreads: z.number().positive().nullable(),
});
export type HostCapabilityCpu = z.infer<typeof HostCapabilityCpu>;

export const HostCapabilityMemory = z.object({
  totalBytes: z.number().int().nonnegative(),
  limitBytes: z.number().int().positive().nullable(),
});
export type HostCapabilityMemory = z.infer<typeof HostCapabilityMemory>;

/**
 * PA-174: Auto-detected host hardware summary (CPU, RAM with cgroup limits,
 * GPU model/VRAM, and containerization flag).
 *
 * Optional on `HostCapabilities` so older backends that predate PA-174 still
 * parse cleanly under `CAPABILITIES_VERSION = 1`.
 */
export const HostCapabilityHardware = z.object({
  cpu: HostCapabilityCpu,
  memory: HostCapabilityMemory,
  gpus: z.array(HostCapabilityGpu),
  containerized: z.boolean(),
});
export type HostCapabilityHardware = z.infer<typeof HostCapabilityHardware>;

/**
 * PA-275: Process backends a host can run terminal PTY sessions on.
 *
 * `direct` is always available (child PTY of the PocketAgent server, including
 * Windows ConPTY). `tmux` provides sessions that survive server restarts and is
 * only available on POSIX hosts where `tmux` is installed.
 */
export const PROCESS_BACKENDS = ['direct', 'tmux'] as const;
export const ProcessBackendId = z.enum(PROCESS_BACKENDS);
export type ProcessBackendId = z.infer<typeof ProcessBackendId>;

/**
 * PA-275: Capability profile advertised by a host.
 *
 * - `full`: durable terminal sessions (`tmux`) are supported on this host.
 * - `lite`: only the `direct` PTY backend is supported (e.g. Windows or a host
 *   without `tmux`); terminal sessions end when the server restarts and tmux
 *   adoption is unavailable.
 */
export const HOST_PROFILES = ['full', 'lite'] as const;
export const HostProfile = z.enum(HOST_PROFILES);
export type HostProfile = z.infer<typeof HostProfile>;

export const HostCapabilities = z.object({
  capabilitiesVersion: z.number().int().positive(),
  platform: z.string(),
  arch: z.string(),
  osVersion: z.string(),
  description: z.string(),
  tags: z.array(z.string()),
  agents: z.array(HostCapabilityAgent),
  executables: z.array(NotableExecutable),
  projects: z.array(HostCapabilityProject),
  pocketAgents: z.array(HostCapabilityPocketAgent),
  /** PA-144: Whether at least one document workspace index exists on this host (contents are never reported). */
  hasWorkspaceIndex: z.boolean().optional(),
  /** PA-174: Auto-detected hardware summary (CPU, RAM incl. cgroup limits, GPUs, containerized). */
  hardware: HostCapabilityHardware.optional(),
  /** PA-275: Host capability profile (`full` vs `lite`). Optional so older backends stay compatible. */
  profile: HostProfile.optional(),
  /** PA-275: Human-readable reasons why this host is running the `lite` profile (empty on `full`). */
  profileReasons: z.array(z.string()).optional(),
  /** PA-275: Process backends supported by this host (measured, e.g. `['direct']` when tmux is unavailable). */
  processBackends: z.array(ProcessBackendId).optional(),
  /** PA-275: Whether adopting foreign tmux panes / creating adoptable tmux sessions is supported. */
  tmuxAdoption: z.boolean().optional(),
  /** PA-275: Whether `tmuxSessionScopeSlice` (`systemd-run --user --scope`) is supported. */
  systemdScope: z.boolean().optional(),
  /** PA-278 / PA-279: Measured desktop control helper availability and status (off by default). */
  desktopControl: HostCapabilityDesktopControl.optional(),
});
export type HostCapabilities = z.infer<typeof HostCapabilities>;

/**
 * The icon set, inline.
 *
 * No icon font and no sprite sheet: a dozen paths cost less than either, they
 * inherit `currentColor` so a disabled or pressed state needs no second asset,
 * and they cannot arrive late and reflow the layout the way a font does.
 *
 * All are drawn on a 24px grid with a 1.7 stroke and round caps, which is what
 * makes them read as one family rather than a pile of clip art.
 */

export type IconName =
  | 'folder'
  | 'chevron-up'
  | 'chevron-down'
  | 'chevron-left'
  | 'chevron-right'
  | 'compose'
  | 'edit'
  | 'code'
  | 'terminal'
  | 'search'
  | 'bell'
  | 'bell-off'
  | 'ellipsis'
  | 'stepper'
  | 'arrow-up'
  | 'arrow-left'
  | 'arrow-right'
  | 'stop'
  | 'laptop'
  | 'host'
  | 'server'
  | 'branch'
  | 'copy'
  | 'check'
  | 'close'
  | 'attach'
  | 'mic'
  | 'live-listen'
  | 'speaker'
  | 'plus'
  | 'minimize'
  | 'shield'
  | 'clock'
  | 'queue'
  | 'webhook'
  | 'webhook-jira'
  | 'webhook-bamboo'
  | 'webhook-forgejo'
  | 'mcp'
  | 'link'
  | 'rotate'
  | 'key'
  | 'play'
  | 'trash'
  | 'agents'
  | 'agent-claude'
  | 'agent-codex'
  | 'agent-agy'
  | 'agent-opencode'
  | 'agent-pi'
  | 'agent-shell'
  | 'agent-generic'
  | 'template'
  | 'download'
  | 'upload'
  | 'hub'
  | 'broadcast'
  | 'brain'
  | 'file'
  | 'info'
  | 'grip'
  | 'globe'
  | 'book'
  | 'eye'
  | 'minus'
  | 'maximize'
  | 'expand'
  | 'sparkles'
  | 'outline'
  | 'dock-left'
  | 'dock-right'
  | 'float-window'
  | 'calendar'
  | 'dashboard'
  | 'pin'
  | 'star'
  | 'external-link'
  | 'menu'
  | 'highlighter'
  | 'callout'
  | 'eye-off'
  | 'layers'
  | 'message-square'
  | 'alert-triangle'
  | 'pen'
  | 'pen-tool'
  | 'eraser'
  | 'undo'
  | 'redo'
  | 'sketch'
  | 'page-ink'
  | 'monitor-smartphone'
  | 'languages'
  | 'settings'
  | 'columns'
  | 'arrow-left-right'
  | 'arrow-up-down'
  | 'notebook'
  | 'hand'
  | 'lasso'
  | 'scissors'
  | 'panel-left'
  | 'bookmark'
  | 'image'
  | 'scan'
  | 'live-text'
  | 'pip'
  | 'qr-code';

interface Props {
  name: IconName;
  /** Pixel size of the square box. Stroke stays visually constant. */
  size?: number;
  className?: string;
}

export function Icon({ name, size = 22, className }: Props): JSX.Element {
  return (
    <svg
      className={className ? `icon ${className}` : 'icon'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  );
}

const PATHS: Record<IconName, JSX.Element> = {
  // Slightly open folder, as in the reference.
  folder: (
    <>
      <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4.2a1.5 1.5 0 0 1 1.1.5l1 1.1a1.5 1.5 0 0 0 1.1.5h6.6A1.5 1.5 0 0 1 20 9.6" />
      <path d="M3 7.6v9.9A1.5 1.5 0 0 0 4.5 19h13.2a1.5 1.5 0 0 0 1.45-1.1l1.6-6A1.2 1.2 0 0 0 19.6 10.4H6.3a1.5 1.5 0 0 0-1.45 1.1L3 18" />
    </>
  ),

  'chevron-up': <path d="M6 14.5 12 8.5 18 14.5" />,

  'chevron-down': <path d="M6 9.5 12 15.5 18 9.5" />,

  'chevron-left': <path d="M14.5 5 8 12l6.5 7" />,

  'chevron-right': <path d="M9.5 5 16 12l-6.5 7" />,

  // Square with a pencil: "write something here".
  compose: (
    <>
      <path d="M18.5 13.2V18a2.5 2.5 0 0 1-2.5 2.5H6A2.5 2.5 0 0 1 3.5 18V8A2.5 2.5 0 0 1 6 5.5h4.8" />
      <path d="M16.4 3.9a1.9 1.9 0 0 1 2.7 2.7l-7.2 7.2-3.4.7.7-3.4Z" />
    </>
  ),

  // A bare pencil, for renaming something that already exists — `compose`'s
  // square-plus-pencil is "write something new here" and reads wrong next to
  // a title that already has text in it.
  edit: (
    <>
      <path d="M4 20h4.2L18.8 9.4a2.1 2.1 0 0 0 0-3l-1.2-1.2a2.1 2.1 0 0 0-3 0L4 15.8Z" />
      <path d="M13.5 6.5 17.5 10.5" />
    </>
  ),

  terminal: (
    <>
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <path d="M7.5 9.5 10.5 12l-3 2.5" />
      <path d="M13 15h4" />
    </>
  ),

  // A `</>` pair: the "Open in code-server" link next to a folder's name.
  code: (
    <>
      <path d="M9.5 7 4 12l5.5 5" />
      <path d="M14.5 7 20 12l-5.5 5" />
    </>
  ),

  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m16 16 4 4" />
    </>
  ),

  bell: (
    <>
      <path d="M18 9a6 6 0 1 0-12 0c0 4.5-1.5 6-1.5 6h15S18 13.5 18 9Z" />
      <path d="M13.7 18.5a2 2 0 0 1-3.4 0" />
    </>
  ),

  'bell-off': (
    <>
      <path d="M18 9a6 6 0 0 0-9.3-5" />
      <path d="M6.1 6.6A6 6 0 0 0 6 9c0 4.5-1.5 6-1.5 6h12" />
      <path d="M13.7 18.5a2 2 0 0 1-3.4 0" />
      <path d="m3.5 3.5 17 17" />
    </>
  ),

  ellipsis: (
    <>
      <circle cx="5.5" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </>
  ),

  // Up/down pair: the affordance the reference uses for "this is selectable".
  stepper: (
    <>
      <path d="M8.5 10 12 6.5 15.5 10" />
      <path d="M8.5 14 12 17.5 15.5 14" />
    </>
  ),

  'arrow-up': (
    <>
      <path d="M12 19V5.5" />
      <path d="m6 11.5 6-6 6 6" />
    </>
  ),

  'arrow-left': (
    <>
      <path d="M19 12H5.5" />
      <path d="m11.5 6-6 6 6 6" />
    </>
  ),

  'arrow-right': (
    <>
      <path d="M5 12h13.5" />
      <path d="m12.5 6 6 6-6 6" />
    </>
  ),

  // A filled square: the universal "stop" glyph, distinct in silhouette from
  // `arrow-up` (not just recolored) since the send button swaps between the
  // two live while an agent is generating — see PromptBox.tsx.
  stop: <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" />,

  laptop: (
    <>
      <rect x="4" y="5" width="16" height="11" rx="1.8" />
      <path d="M2.5 19.5h19" />
    </>
  ),

  // One machine: a single rounded unit with a status LED and a slot (PA-107).
  // Deliberately the same vocabulary as `agents` — rounded rect, a filled dot
  // — so a host tile and the rail's "All" tile read as one family at 18px.
  // The two-bay chassis it replaced (still `server`) was busy at that size.
  // Used for a host everywhere one is drawn: rail, sheet and header chip.
  host: (
    <>
      <rect x="3.5" y="6" width="17" height="12" rx="2.5" />
      <circle cx="8" cy="12" r="1" fill="currentColor" stroke="none" />
      <path d="M12 12h4.5" />
    </>
  ),

  server: (
    <>
      <rect x="3" y="4.5" width="18" height="6.5" rx="1.5" />
      <rect x="3" y="13" width="18" height="6.5" rx="1.5" />
      <path d="M7 7.75h.01M14 7.75h3M7 16.25h.01M14 16.25h3" />
    </>
  ),

  branch: (
    <>
      <circle cx="7" cy="6" r="2.2" />
      <circle cx="7" cy="18" r="2.2" />
      <circle cx="17" cy="9" r="2.2" />
      <path d="M7 8.2v7.6" />
      <path d="M17 11.2c0 3-2.4 4.3-5 4.6" />
    </>
  ),

  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2.2" />
      <path d="M15 6.5A2.5 2.5 0 0 0 12.5 4H6.5A2.5 2.5 0 0 0 4 6.5v6A2.5 2.5 0 0 0 6.5 15" />
    </>
  ),

  // A card with a second one behind it and a plus: "one definition, copied
  // onto more than one machine". Distinct from `copy`, which is the clipboard
  // action everywhere else in this app.
  template: (
    <>
      <rect x="3.5" y="7" width="12" height="13" rx="2.2" />
      <path d="M7 4h11a2.2 2.2 0 0 1 2.2 2.2v11" />
      <path d="M9.5 13.5h6" />
      <path d="M12.5 10.5v6" />
    </>
  ),

  check: <path d="m5 12.5 4.5 4.5L19 7" />,

  close: <path d="m6 6 12 12M18 6 6 18" />,

  // A paperclip: "attach a file" — used for the attach menu's "Add photos &
  // files" item, so it reads distinctly from `compose`'s pencil-in-square.
  attach: (
    <path d="M16.5 6.5v9a4 4 0 0 1-8 0v-10a2.5 2.5 0 0 1 5 0v9a1 1 0 0 1-2 0v-8" />
  ),

  // A classic mic capsule on a stand: PA-20's push-to-talk button. Distinct
  // silhouette from `attach`'s paperclip and `plus`'s cross so a phone-sized
  // composer row can tell "record" apart from "attach a file" at a glance.
  mic: (
    <>
      <rect x="9" y="3.5" width="6" height="11" rx="3" />
      <path d="M6 11.5a6 6 0 0 0 12 0" />
      <path d="M12 17.5v3M9 20.5h6" />
    </>
  ),

  // A small mic with sound waves radiating from it: PA-20 Phase 2's
  // continuous live-listen toggle — distinct silhouette from the plain
  // `mic` capsule (push-to-talk) so the two input modes never look like the
  // same button in two states. Colour/pulsing for "currently on" comes from
  // CSS (`.live-listen-btn.active`), same convention `mic-btn.recording`
  // already uses, rather than a second icon variant.
  'live-listen': (
    <>
      <rect x="10" y="9" width="4" height="7" rx="2" />
      <path d="M12 16v2.5" />
      <path d="M15.5 8.5a5 5 0 0 1 0 7M17.7 6.3a8 8 0 0 1 0 11.4" />
      <path d="M8.5 8.5a5 5 0 0 0 0 7M6.3 6.3a8 8 0 0 0 0 11.4" />
    </>
  ),

  // A speaker cone with two arcs: PA-84's "what was read aloud" disclosure on
  // an assistant reply. Deliberately the *output* counterpart to `mic` and
  // `live-listen`, which are both input — an arc-radiating mic here would make
  // "the agent spoke this" look like "the mic is on", which is the one
  // confusion a voice UI cannot afford.
  speaker: (
    <>
      <path d="M11 5.5 6.5 9H4a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h2.5L11 18.5Z" />
      <path d="M15 9.5a3.5 3.5 0 0 1 0 5M17.8 7a7 7 0 0 1 0 10" />
    </>
  ),

  // A plain "+": the prompt box's attach trigger, same glyph most chat apps
  // use for "more to add here" — opens a menu rather than a file picker
  // directly, so it can grow beyond photos & files without changing what a
  // click on it does.
  plus: (
    <path d="M12 5v14M5 12h14" />
  ),

  // A single low line: the OS-standard "minimize" glyph, distinct in
  // silhouette from `close`'s X so the approval sheet's collapse control
  // can't be mistaken for dismissing the request outright.
  minimize: <path d="M5 18h14" />,

  // A closed shield: the settings row that gates every tool call behind (or
  // removes) an approval prompt — distinct in silhouette from `check`, which
  // reads as "done" rather than "guarded".
  shield: <path d="M12 3.5 5.5 6v5.2c0 4.6 2.9 7.6 6.5 8.8 3.6-1.2 6.5-4.2 6.5-8.8V6Z" />,
  // A clock face with hands at 10:2 rather than the usual 12:3, so the two
  // strokes stay distinguishable at the 8px overlay size the project tree
  // renders it at — at 12:3 the vertical hand merges into the circle's edge.
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  // Three stacked bars with the top one held back: a line of things waiting
  // their turn. Deliberately not `clock` (already the scheduled-job glyph, and
  // a queue is not a schedule) and not an hourglass, which reads as "slow"
  // rather than "next".
  queue: (
    <>
      <path d="M4 7.5h11" />
      <path d="M4 12h16" />
      <path d="M4 16.5h16" />
      <circle cx="19" cy="7.5" r="1.6" />
    </>
  ),
  // Three nodes joined by two arcs: one event fanning out along a path.
  // Deliberately not a plug (reads as "connect a device") and not a lightning
  // bolt (reads as "fast"). The nodes sit at different heights so it cannot be
  // confused with `branch`, whose circles are vertically stacked.
  webhook: (
    <>
      <circle cx="6.5" cy="8" r="2.2" />
      <circle cx="17.5" cy="8" r="2.2" />
      <circle cx="12" cy="18" r="2.2" />
      <path d="M8.1 9.6 10.6 15.9" />
      <path d="M15.9 9.6 13.4 15.9" />
      <path d="M8.7 8h6.6" />
    </>
  ),
  // PA-118: a plug — "another agent plugged in over MCP". Distinct from
  // `webhook`'s fan-out (an event from outside) and `agent-generic` (a Pocket
  // Agent), because a chat an MCP client started is neither.
  mcp: (
    <>
      <path d="M9 3v4" />
      <path d="M15 3v4" />
      <path d="M7 7h10v4a5 5 0 0 1-10 0V7Z" />
      <path d="M12 16v5" />
    </>
  ),
  // A tag with a punched hole: a Jira issue, not a generic event — distinct
  // silhouette from the plain `webhook` fan-out so a project-tree row can
  // tell a Jira-triggered webhook apart from a Bamboo one at a glance.
  'webhook-jira': (
    <>
      <path d="M5 5.5h7l7 7-7 7-7-7v-7Z" />
      <circle cx="8.2" cy="8.2" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  // A bamboo stalk with its nodes: literal reading of the product name, the
  // same move `agent-shell`'s nautilus makes. Distinct from `branch` (three
  // circles) and `ellipsis` (three dots) — this is a single stalk with rungs.
  'webhook-bamboo': (
    <>
      <path d="M12 4v16" />
      <path d="M8.5 8h7M8.5 12h7M8.5 16h7" />
    </>
  ),
  // A git-forge fork/merge mark with two nodes: distinct silhouette for Forgejo webhooks.
  'webhook-forgejo': (
    <>
      <circle cx="8" cy="6.5" r="2" />
      <circle cx="8" cy="17.5" r="2" />
      <circle cx="16.5" cy="9.5" r="2" />
      <path d="M8 8.5v7M8 14c0-2.5 2-4.5 6.5-4.5" />
    </>
  ),
  // Two interlocking links, for the endpoint card's header.
  link: (
    <>
      <path d="M10.2 13.8a3.4 3.4 0 0 1 0-4.8l2.3-2.3a3.4 3.4 0 0 1 4.8 4.8l-1 1" />
      <path d="M13.8 10.2a3.4 3.4 0 0 1 0 4.8l-2.3 2.3a3.4 3.4 0 0 1-4.8-4.8l1-1" />
    </>
  ),
  // A key, for revealing a secret. Bow and shaft rather than a padlock, which
  // would read as "locked" — this button unlocks something.
  key: (
    <>
      <circle cx="8" cy="12" r="3.5" />
      <path d="M11.5 12h8.5" />
      <path d="M17 12v3" />
      <path d="M20 12v2.2" />
    </>
  ),
  // A circular arrow, for rotating a secret. Distinct from `play` (a solid
  // triangle) so "replace this" never reads as "run this".
  rotate: (
    <>
      <path d="M20 12a8 8 0 1 1-2.6-5.9" />
      <path d="M20 4v4.5h-4.5" />
    </>
  ),
  // A solid triangle, not an outlined one: this is "run now", and at 16px an
  // outlined play reads as a hollow arrow pointing nowhere.
  play: <path d="M9 6.5 17.5 12 9 17.5Z" fill="currentColor" stroke="none" />,
  // A lidded bin. Distinct from `close` (an X, "take this off the list") by
  // carrying a lid and a body — this one destroys something.
  trash: (
    <>
      <path d="M4.5 7.5h15" />
      <path d="M9.5 7.5V5.5h5v2" />
      <path d="M6.5 7.5 7.4 19a1 1 0 0 0 1 .9h7.2a1 1 0 0 0 1-.9l.9-11.5" />
    </>
  ),

  // Two overlapping cards with a pair of eyes on the front one: "a fleet",
  // not one agent — distinct from `branch`'s three-node graph, which is
  // about lineage rather than a set of running things.
  agents: (
    <>
      <rect x="3" y="7" width="12" height="10" rx="2.5" />
      <rect x="9" y="4" width="12" height="10" rx="2.5" />
      <circle cx="13.3" cy="9" r="1" fill="currentColor" stroke="none" />
      <circle cx="17.3" cy="9" r="1" fill="currentColor" stroke="none" />
    </>
  ),

  // Mascots, one per agent id (`apps/server/src/agents/registry.ts`). Simple
  // distinguishing motifs in the same stroke family, not literal art — a
  // fleet card needs to tell agent types apart at a glance, not illustrate
  // them.
  'agent-claude': (
    <>
      <rect x="4" y="4" width="16" height="16" rx="5" />
      <path d="M12 8v8M8.5 9.5l7 5M15.5 9.5l-7 5" />
    </>
  ),

  'agent-codex': (
    <>
      <rect x="7" y="7" width="10" height="10" rx="1.5" />
      <path d="M9 7V4M12 7V4M15 7V4M9 20v-3M12 20v-3M15 20v-3M7 9H4M7 12H4M7 15H4M20 9h-3M20 12h-3M20 15h-3" />
    </>
  ),

  // Antigravity CLI: a rocket lifting off.
  'agent-agy': (
    <>
      <path d="M12 3c2.5 2 3.5 5.5 3.5 8.5 0 2-1 4-3.5 6-2.5-2-3.5-4-3.5-6C8.5 8.5 9.5 5 12 3Z" />
      <circle cx="12" cy="9" r="1.2" />
      <path d="M8.5 13.5 6 16M15.5 13.5 18 16M10.5 17.5 9.5 20.5M13.5 17.5 14.5 20.5" />
    </>
  ),

  // A face made of `<` `>`, for the agent whose name is literally "open code".
  'agent-opencode': (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.5 9 7 12l2.5 3M14.5 9 17 12l-2.5 3" />
    </>
  ),

  // A π glyph with two eyes above it — the agent is named after the symbol.
  'agent-pi': (
    <>
      <circle cx="9.3" cy="6.7" r="1" fill="currentColor" stroke="none" />
      <circle cx="14.7" cy="6.7" r="1" fill="currentColor" stroke="none" />
      <path d="M7 10h10M9.5 10v7.5M14.5 10c0 3-.3 5.5-1 7.5" />
    </>
  ),

  // A literal shell (nautilus spiral), for the plain shell/terminal agent.
  'agent-shell': (
    <>
      <path d="M12 19c-4 0-6-2.5-6-6 0-3 2-5 5-5 2.4 0 4 1.6 4 3.8 0 1.8-1.2 3-2.8 3-1.4 0-2.4-1-2.4-2.3 0-1 .8-1.7 1.7-1.7" />
      <path d="M4 19h16" />
    </>
  ),

  // Fallback for an agent id the client does not specifically recognize —
  // a plain robot head, since the registry can grow without a client update.
  'agent-generic': (
    <>
      <rect x="5" y="6" width="14" height="12" rx="3" />
      <circle cx="9.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="14.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <path d="M12 3v3" />
      <circle cx="12" cy="2.4" r="0.9" fill="currentColor" stroke="none" />
    </>
  ),

  download: (
    <>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </>
  ),

  upload: (
    <>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
    </>
  ),

  // PA-110: the Hub itself — one node that the host glyphs hang off. A
  // different silhouette from `host` and `agents` on purpose: the rail puts
  // all three side by side, and "the Hub" must not read as a fourth machine.
  hub: (
    <>
      <circle cx="12" cy="12" r="2.6" />
      <circle cx="12" cy="4.2" r="1.9" />
      <circle cx="5" cy="17.6" r="1.9" />
      <circle cx="19" cy="17.6" r="1.9" />
      <path d="M12 9.4V6.1M9.8 13.5l-3.3 2.8M14.2 13.5l3.3 2.8" />
    </>
  ),

  // PA-110: "heard on the network" — discovery over mDNS.
  broadcast: (
    <>
      <circle cx="12" cy="17" r="1.3" fill="currentColor" stroke="none" />
      <path d="M8.6 13.6a4.8 4.8 0 0 1 6.8 0" />
      <path d="M5.6 10.6a9 9 0 0 1 12.8 0" />
    </>
  ),

  // PA-113: Brain / thinking icon for reasoning effort and thinking toggle.
  brain: (
    <>
      <path d="M12 5a3 3 0 0 0-5.5-1.5 3.5 3.5 0 0 0-4 4.5 3 3 0 0 0 .5 3.5 3.5 3.5 0 0 0 2 5.5 3 3 0 0 0 4 2V5" />
      <path d="M12 5a3 3 0 0 1 5.5-1.5 3.5 3.5 0 0 1 4 4.5 3 3 0 0 1-.5 3.5 3.5 3.5 0 0 1-2 5.5 3 3 0 0 1-4 2V5" />
      <path d="M7 13a2.5 2.5 0 0 1 5 0M12 13a2.5 2.5 0 0 1 5 0" />
    </>
  ),

  // PA-128: File / document icon for workspace artifacts.
  file: (
    <>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </>
  ),

  // PA-349: Document / whiteboard scanner viewfinder corners + scan line.
  scan: (
    <>
      <path d="M4 8V6a2 2 0 0 1 2-2h2" />
      <path d="M16 4h2a2 2 0 0 1 2 2v2" />
      <path d="M4 16v2a2 2 0 0 0 2 2h2" />
      <path d="M16 20h2a2 2 0 0 0 2-2v-2" />
      <path d="M7 12h10" />
    </>
  ),

  // PA-131: an "about this" disclosure — a circled i, so it reads as
  // information rather than a warning or an action.
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5" />
      <path d="M12 7.75v.01" />
    </>
  ),

  // PA-178: the shared browser — in a project's or Pocket Agent's menu, its
  // tree row, and the address bar's "go to" suggestion.
  globe: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z" />
    </>
  ),
  // PA-158: 6-dot vertical drag grip for reordering providers and models.
  grip: (
    <>
      <circle cx="9" cy="6" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="15" cy="6" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="9" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="15" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="9" cy="18" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="15" cy="18" r="1.3" fill="currentColor" stroke="none" />
    </>
  ),
  // PA-188: Notes vault book icon.
  book: (
    <>
      <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
      <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
    </>
  ),
  // PA-188: Read-mode toggle icon for notes.
  eye: (
    <>
      <path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  // PA-201: Zoom-out / subtract icon for Mermaid diagram toolbar.
  minus: <path d="M5 12h14" />,
  // PA-201: Maximize floating panel / reset diagram fit.
  maximize: (
    <>
      <polyline points="15 3 21 3 21 9" />
      <polyline points="9 21 3 21 3 15" />
      <line x1="21" y1="3" x2="14" y2="10" />
      <line x1="3" y1="21" x2="10" y2="14" />
    </>
  ),
  // PA-201: Fullscreen expand icon for Mermaid diagrams.
  expand: (
    <>
      <polyline points="15 3 21 3 21 9" />
      <polyline points="9 3 3 3 3 9" />
      <polyline points="21 15 21 21 15 21" />
      <polyline points="3 15 3 21 9 21" />
    </>
  ),
  // PA-201: Sparkles icon for floating Vault AI Chat pill & header.
  sparkles: (
    <>
      <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
      <path d="M19 3v3" />
      <path d="M17.5 4.5h3" />
      <path d="M5 17v3" />
      <path d="M3.5 18.5h3" />
    </>
  ),
  // PA-204: Indented heading hierarchy list for the Note Outline toggle.
  outline: (
    <>
      <path d="M4 6h16" />
      <path d="M8 12h12" />
      <path d="M8 18h10" />
      <circle cx="4.5" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="4.5" cy="18" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  // PA-219: Dock / collapse left sidebar panel.
  'dock-left': (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
    </>
  ),
  // PA-204: Dock panel into the right-hand rail.
  'dock-right': (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M15 4v16" />
    </>
  ),
  // PA-204: Pop panel out into a floating movable window.
  'float-window': (
    <>
      <rect x="4" y="5" width="13" height="11" rx="2" />
      <path d="M8 19h10a2 2 0 0 0 2-2V9" />
    </>
  ),
  // PA-207: Calendar virtual view & date navigation icon.
  calendar: (
    <>
      <rect x="3" y="4.5" width="18" height="16.5" rx="2" />
      <line x1="8" y1="2.5" x2="8" y2="6.5" />
      <line x1="16" y1="2.5" x2="16" y2="6.5" />
      <line x1="3" y1="9.5" x2="21" y2="9.5" />
    </>
  ),
  // PA-211: Dashboard grid icon.
  dashboard: (
    <>
      <rect x="3" y="3" width="7.5" height="9" rx="1.5" />
      <rect x="13.5" y="3" width="7.5" height="5.5" rx="1.5" />
      <rect x="13.5" y="11.5" width="7.5" height="9.5" rx="1.5" />
      <rect x="3" y="15" width="7.5" height="6" rx="1.5" />
    </>
  ),
  // PA-211: Pin icon for pinned dashboards.
  pin: (
    <>
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </>
  ),
  // 5-point star icon for starred notes and the virtual Starred folder.
  star: (
    <path d="M12 3.2 14.65 8.56l5.92.86-4.29 4.18 1.01 5.9L12 16.71 6.71 19.5l1.01-5.9L3.43 9.42l5.92-.86Z" />
  ),
  // PA-255: Pop out / open in breakout window or return to full app.
  'external-link': (
    <>
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <polyline points="15 3 21 3 21 9" />
      <line x1="10" y1="14" x2="21" y2="3" />
    </>
  ),
  // PA-255: Hamburger menu trigger for the phone breakout file tree sheet.
  menu: (
    <>
      <line x1="4" y1="6.5" x2="20" y2="6.5" />
      <line x1="4" y1="12" x2="20" y2="12" />
      <line x1="4" y1="17.5" x2="20" y2="17.5" />
    </>
  ),
  // PA-282: Angled highlighter marker tip for Notes annotations dock tab & controls.
  highlighter: (
    <>
      <path d="m9 11-6 6v3h9l3-3" />
      <path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4" />
    </>
  ),
  // PA-282: Callout card glyph (left accent bar + lines) for personal callout annotations.
  callout: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M7.5 8.5v7" />
      <path d="M11 9.5h6" />
      <path d="M11 13.5h4.5" />
    </>
  ),
  // PA-282: Crossed eye for "hide annotations on page" clean reading toggle.
  'eye-off': (
    <>
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 10 8 10 8a18.5 18.5 0 0 1-2.16 3.19" />
      <path d="M6.61 6.61A13.52 13.52 0 0 0 2 12s3 8 10 8a9.74 9.74 0 0 0 5.39-1.61" />
      <line x1="2" y1="2" x2="22" y2="22" />
    </>
  ),
  // PA-282: Stacked layers for switching callout annotations to inline card mode.
  layers: (
    <>
      <polygon points="12 3 21 8 12 13 3 8 12 3" />
      <polyline points="3 12.5 12 17.5 21 12.5" />
      <polyline points="3 17 12 22 21 17" />
    </>
  ),
  // PA-282: Speech bubble for remarks and popover display mode toggle.
  'message-square': (
    <path d="M20 14.5a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2Z" />
  ),
  // PA-282: Warning triangle for unanchored annotations bucket and invalid sidecar banner.
  'alert-triangle': (
    <>
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </>
  ),
  // PA-285: Fine pen nib for freehand ink drawing tool.
  pen: (
    <path d="M21.17 6.81a1 1 0 0 0-3.98-3.98L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5Z" />
  ),
  // PA-285: Fountain/marker nib for Ink palette toggle, Diagram markup & Ink Highlighter.
  'pen-tool': (
    <>
      <path d="m12 19 7-7 3 3-7 7-3-3Z" />
      <path d="m18 13-1.5-7.5L2 2l3.5 14.5L13 18l5-5Z" />
      <path d="m2 2 7.586 7.586" />
      <circle cx="11" cy="11" r="2" />
    </>
  ),
  // PA-285: Stroke eraser for freehand ink canvases.
  eraser: (
    <>
      <path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21" />
      <path d="M22 21H7" />
      <path d="m5 11 9 9" />
    </>
  ),
  // PA-285: Undo arrow for ink stroke history.
  undo: (
    <>
      <path d="M9 14 4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11" />
    </>
  ),
  // PA-285: Redo arrow for ink stroke history.
  redo: (
    <>
      <path d="m15 14 5-5-5-5" />
      <path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13" />
    </>
  ),
  // PA-285: Sketch pad card glyph for "+ Sketch" / "Insert Sketch Card".
  sketch: (
    <>
      <path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
      <path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z" />
    </>
  ),
  // PA-285: Document with ink line for Page Ink mode toggle.
  'page-ink': (
    <>
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M8 13h8" />
      <path d="M8 17c1.5-1 3 1 4.5 0s2.5-1 3.5 0" />
    </>
  ),
  // PA-285: Wider-screen indicator for prose ink viewport width mismatch chip & preview modal.
  'monitor-smartphone': (
    <>
      <path d="M18 8V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h8" />
      <path d="M10 19v-3.96 3.15" />
      <path d="M7 19h5" />
      <rect width="6" height="10" x="16" y="12" rx="2" />
    </>
  ),
  // PA-286: Languages glyph for context-aware selection Translate action.
  languages: (
    <>
      <path d="m5 8 6 6" />
      <path d="m4 14 6-6 2-3" />
      <path d="M2 5h12" />
      <path d="M7 2h1" />
      <path d="m22 22-5-10-5 10" />
      <path d="M14 18h6" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </>
  ),
  // Two-column split layout toggle for side-by-side note editing + preview.
  columns: (
    <>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M12 3v18" />
    </>
  ),
  // Horizontal swap arrows for flipping editor/preview sides in split view.
  'arrow-left-right': (
    <>
      <path d="M8 3 4 7l4 4" />
      <path d="M4 7h16" />
      <path d="m16 21 4-4-4-4" />
      <path d="M20 17H4" />
    </>
  ),
  // Vertical double arrows for synchronized scrolling in split view.
  'arrow-up-down': (
    <>
      <path d="m21 16-4 4-4-4" />
      <path d="M17 20V4" />
      <path d="m3 8 4-4 4 4" />
      <path d="M7 4v16" />
    </>
  ),
  // PA-296: Bound ink notebook icon (distinct from plain Markdown file icon).
  notebook: (
    <>
      <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20" />
      <path d="M8 7h6" />
      <path d="M8 11c1.2-.8 2.4.8 3.6 0s2.4-.8 3.4 0" />
    </>
  ),
  // PA-296: Hand / Navigate & follow-links tool.
  hand: (
    <>
      <path d="M18 11V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2" />
      <path d="M14 10V4a2 2 0 0 0-2-2 2 2 0 0 0-2 2v2" />
      <path d="M10 10.5V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2v8" />
      <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
    </>
  ),
  // PA-296: Freehand lasso selection tool.
  lasso: (
    <>
      <path d="M7 22a5 5 0 0 1-2-4" />
      <path d="M7 16.93c.96.43 1.96.74 2.99.91" />
      <path d="M3.34 14A6.8 6.8 0 0 1 2 10c0-4.42 4.48-8 10-8s10 3.58 10 8a7.19 7.19 0 0 1-.33 2" />
      <path d="M5 18a2 2 0 1 0 0-4 2 2 0 0 0 0 4z" />
      <path d="M14.33 22h-.09a.35.35 0 0 1-.24-.32v-10a.34.34 0 0 1 .33-.34c.08 0 .15.03.21.08l7.34 6a.33.33 0 0 1-.21.59h-4.49l-2.57 3.85a.35.35 0 0 1-.28.14z" />
    </>
  ),
  // PA-296: Partial stroke-splitting eraser icon.
  scissors: (
    <>
      <circle cx="6" cy="6" r="3" />
      <path d="M8.12 8.12 12 12" />
      <path d="M20 4 8.12 15.88" />
      <circle cx="6" cy="18" r="3" />
      <path d="M14.8 14.8 20 20" />
    </>
  ),
  // PA-296: Page thumbnail strip toggle.
  'panel-left': (
    <>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M9 3v18" />
    </>
  ),
  // Bookmark / flag page icon.
  bookmark: <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1Z" />,
  image: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="m21 16-5-5L5 20" />
    </>
  ),
  // PA-358: Live Text OCR viewfinder icon (viewfinder corners + text lines).
  'live-text': (
    <>
      <path d="M3 7V5a2 2 0 0 1 2-2h2" />
      <path d="M17 3h2a2 2 0 0 1 2 2v2" />
      <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
      <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
      <path d="M7 9h10" />
      <path d="M7 12h10" />
      <path d="M7 15h6" />
    </>
  ),
  // PA-358: Picture-in-Picture pop-out monitor icon.
  pip: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <rect x="12" y="11" width="6.5" height="5.5" rx="1" />
    </>
  ),
  'qr-code': (
    <>
      <rect x="3" y="3" width="6" height="6" rx="1" />
      <rect x="15" y="3" width="6" height="6" rx="1" />
      <rect x="3" y="15" width="6" height="6" rx="1" />
      <path d="M15 15h2v2h-2z" />
      <path d="M19 15h2v2h-2z" />
      <path d="M15 19h2v2h-2z" />
      <path d="M19 19h2v2h-2z" />
      <path d="M11 3v4" />
      <path d="M11 11h2" />
      <path d="M3 11h4" />
    </>
  ),
};

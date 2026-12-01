/**
 * PA-191: Coordinates live-listen mic capture and TTS playback ownership across
 * mounted panes sharing the same session or Pocket Agent chat.
 *
 * Rules:
 * 1. An inactive embedded side-panel pane (`embedded && !active`) never owns
 *    voice/TTS so collapsing the vault panel or switching away from the vault
 *    tab silences it locally.
 * 2. A standalone full-page desktop tab (`!embedded`) keeps owning voice/TTS
 *    even when you switch to another desktop tab mid-reply — preserving exact
 *    pre-PA-191 full-page behaviour whenever no other copy is active.
 * 3. If two copies of the same chat are mounted simultaneously (e.g. vault side
 *    panel + full desktop tab), strictly one copy owns voice/TTS at a time:
 *    whichever eligible copy is currently `active` (preferring non-embedded on
 *    a tie), or the first eligible full-page tab if all copies are inactive.
 */

export interface VoiceOwnerState {
  active: boolean;
  embedded: boolean;
}

export interface VoiceOwnerEntry extends VoiceOwnerState {
  id: string;
}

export interface VoiceOwnerHandle {
  update: (next: VoiceOwnerState) => void;
  ownsVoice: () => boolean;
  release: () => void;
}

export function resolveVoiceOwnerId(entries: readonly VoiceOwnerEntry[]): string | null {
  const eligible = entries.filter((e) => !(e.embedded && !e.active));
  if (eligible.length === 0) return null;

  const activeNonEmbedded = eligible.find((e) => e.active && !e.embedded);
  if (activeNonEmbedded) return activeNonEmbedded.id;

  const activeAny = eligible.find((e) => e.active);
  if (activeAny) return activeAny.id;

  return eligible[0]!.id;
}

interface InternalEntry extends VoiceOwnerEntry {
  onChange: () => void;
}

export class VoiceOwnershipRegistry {
  private readonly groups = new Map<string, InternalEntry[]>();
  private seq = 0;

  register(key: string, initial: VoiceOwnerState, onChange: () => void): VoiceOwnerHandle {
    const id = `vo_${++this.seq}`;
    const entry: InternalEntry = { id, active: initial.active, embedded: initial.embedded, onChange };
    let list = this.groups.get(key);
    if (!list) {
      list = [];
      this.groups.set(key, list);
    }
    list.push(entry);
    this.notifyPeers(key, id);

    let released = false;
    return {
      update: (next) => {
        if (released) return;
        if (entry.active === next.active && entry.embedded === next.embedded) return;
        entry.active = next.active;
        entry.embedded = next.embedded;
        this.notifyAll(key);
      },
      ownsVoice: () => {
        if (released) return false;
        const current = this.groups.get(key);
        if (!current) return false;
        return resolveVoiceOwnerId(current) === id;
      },
      release: () => {
        if (released) return;
        released = true;
        const current = this.groups.get(key);
        if (!current) return;
        const nextList = current.filter((item) => item.id !== id);
        if (nextList.length === 0) {
          this.groups.delete(key);
        } else {
          this.groups.set(key, nextList);
          this.notifyAll(key);
        }
      },
    };
  }

  private notifyPeers(key: string, exceptId: string): void {
    const list = this.groups.get(key);
    if (!list) return;
    for (const item of [...list]) {
      if (item.id !== exceptId) item.onChange();
    }
  }

  private notifyAll(key: string): void {
    const list = this.groups.get(key);
    if (!list) return;
    for (const item of [...list]) {
      item.onChange();
    }
  }
}

export const voiceOwners = new VoiceOwnershipRegistry();

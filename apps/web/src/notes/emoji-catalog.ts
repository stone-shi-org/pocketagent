/**
 * PA-205 (Notes v2 3): Curated searchable emoji catalog and recent-icon storage
 * for the Notes icon picker.
 */

export interface EmojiCatalogItem {
  emoji: string;
  label: string;
  keywords: string;
}

export const EMOJI_CATALOG: readonly EmojiCatalogItem[] = [
  // Folders, documents & notes
  { emoji: '📁', label: 'Folder', keywords: 'folder directory archive' },
  { emoji: '📂', label: 'Open Folder', keywords: 'folder open directory' },
  { emoji: '🗂️', label: 'Card Index Dividers', keywords: 'organize tabs folders' },
  { emoji: '🗃️', label: 'Card File Box', keywords: 'archive box storage' },
  { emoji: '📥', label: 'Inbox', keywords: 'inbox incoming tray' },
  { emoji: '📤', label: 'Outbox', keywords: 'outbox send' },
  { emoji: '📝', label: 'Memo', keywords: 'note write edit document' },
  { emoji: '📄', label: 'Page', keywords: 'file document page' },
  { emoji: '📋', label: 'Clipboard', keywords: 'clipboard list checklist' },
  { emoji: '📌', label: 'Pushpin', keywords: 'pin important sticky' },
  { emoji: '📎', label: 'Paperclip', keywords: 'attach attachment clip' },
  { emoji: '📚', label: 'Books', keywords: 'books reading library knowledge' },
  { emoji: '📖', label: 'Open Book', keywords: 'book read study guide' },
  { emoji: '📓', label: 'Notebook', keywords: 'notebook journal diary' },
  { emoji: '📔', label: 'Journal', keywords: 'journal diary notebook' },
  { emoji: '📰', label: 'Newspaper', keywords: 'news article feed' },
  { emoji: '🔖', label: 'Bookmark', keywords: 'bookmark saved reference' },
  { emoji: '🏷️', label: 'Label', keywords: 'tag label category' },
  // Work, code & tech
  { emoji: '💻', label: 'Laptop', keywords: 'computer code dev tech' },
  { emoji: '🖥️', label: 'Desktop', keywords: 'monitor screen computer' },
  { emoji: '⌨️', label: 'Keyboard', keywords: 'type code keyboard' },
  { emoji: '🛠️', label: 'Hammer and Wrench', keywords: 'tools build settings engineering' },
  { emoji: '⚙️', label: 'Gear', keywords: 'settings config system' },
  { emoji: '🔧', label: 'Wrench', keywords: 'fix tool wrench' },
  { emoji: '🧪', label: 'Test Tube', keywords: 'experiment lab science test' },
  { emoji: '🔬', label: 'Microscope', keywords: 'research analysis science' },
  { emoji: '🤖', label: 'Robot', keywords: 'ai agent bot automation' },
  { emoji: '🧠', label: 'Brain', keywords: 'idea memory thinking knowledge second brain' },
  { emoji: '💡', label: 'Light Bulb', keywords: 'idea tip insight' },
  { emoji: '🚀', label: 'Rocket', keywords: 'launch project ship startup' },
  { emoji: '🛰️', label: 'Satellite', keywords: 'network cloud space' },
  { emoji: '🌐', label: 'Globe', keywords: 'web internet world' },
  { emoji: '🔗', label: 'Link', keywords: 'url link connection' },
  { emoji: '🔒', label: 'Lock', keywords: 'private security password' },
  { emoji: '🔑', label: 'Key', keywords: 'key auth secret access' },
  { emoji: '🛡️', label: 'Shield', keywords: 'security protect guard' },
  { emoji: '📊', label: 'Bar Chart', keywords: 'analytics metrics data chart' },
  { emoji: '📈', label: 'Chart Increasing', keywords: 'growth finance stocks metrics' },
  { emoji: '💼', label: 'Briefcase', keywords: 'work job business career' },
  { emoji: '🏢', label: 'Office', keywords: 'company work building' },
  { emoji: '💰', label: 'Money Bag', keywords: 'finance budget money' },
  { emoji: '💳', label: 'Credit Card', keywords: 'payment finance billing' },
  // Planning, time & status
  { emoji: '📅', label: 'Calendar', keywords: 'date schedule daily plan' },
  { emoji: '🗓️', label: 'Spiral Calendar', keywords: 'calendar schedule planning' },
  { emoji: '⏰', label: 'Alarm Clock', keywords: 'time reminder deadline' },
  { emoji: '⏳', label: 'Hourglass', keywords: 'waiting time timer' },
  { emoji: '✅', label: 'Check Mark', keywords: 'done complete task todo' },
  { emoji: '☑️', label: 'Ballot Box Check', keywords: 'task checklist done' },
  { emoji: '🎯', label: 'Direct Hit', keywords: 'goal target focus okr' },
  { emoji: '🏆', label: 'Trophy', keywords: 'win achievement award' },
  { emoji: '⭐', label: 'Star', keywords: 'favorite highlight star' },
  { emoji: '✨', label: 'Sparkles', keywords: 'magic highlight clean ai' },
  { emoji: '🔥', label: 'Fire', keywords: 'hot urgent streak trending' },
  { emoji: '⚡', label: 'High Voltage', keywords: 'fast quick energy zap' },
  { emoji: '🚩', label: 'Flag', keywords: 'flag alert milestone' },
  { emoji: '⚠️', label: 'Warning', keywords: 'alert caution warning' },
  { emoji: '❌', label: 'Cross Mark', keywords: 'cancel error blocked' },
  { emoji: '❓', label: 'Question', keywords: 'help faq question' },
  { emoji: '💬', label: 'Speech Balloon', keywords: 'chat meeting discussion' },
  { emoji: '📢', label: 'Loudspeaker', keywords: 'announcement broadcast' },
  // Life, personal & creative
  { emoji: '🏠', label: 'House', keywords: 'home personal family' },
  { emoji: '👤', label: 'Person', keywords: 'people profile contact' },
  { emoji: '👥', label: 'People', keywords: 'team group contacts' },
  { emoji: '❤️', label: 'Red Heart', keywords: 'love health favorite' },
  { emoji: '🎨', label: 'Palette', keywords: 'art design creative draw' },
  { emoji: '🎬', label: 'Clapper Board', keywords: 'movie film video media' },
  { emoji: '🎵', label: 'Musical Note', keywords: 'music audio song' },
  { emoji: '📷', label: 'Camera', keywords: 'photo image photography' },
  { emoji: '🎮', label: 'Video Game', keywords: 'game gaming hobby' },
  { emoji: '✈️', label: 'Airplane', keywords: 'travel trip flight vacation' },
  { emoji: '🗺️', label: 'World Map', keywords: 'travel map places' },
  { emoji: '🍽️', label: 'Fork and Knife', keywords: 'food recipe cooking restaurant' },
  { emoji: '☕', label: 'Coffee', keywords: 'coffee cafe morning break' },
  { emoji: '🏋️', label: 'Weight Lifter', keywords: 'fitness workout gym health' },
  { emoji: '🏃', label: 'Runner', keywords: 'running sport exercise' },
  { emoji: '🎓', label: 'Graduation Cap', keywords: 'learning school study course' },
  { emoji: '🌱', label: 'Seedling', keywords: 'growth garden evergreen notes' },
  { emoji: '🌿', label: 'Herb', keywords: 'nature plant leaf' },
  { emoji: '🌳', label: 'Tree', keywords: 'tree forest nature' },
  { emoji: '☀️', label: 'Sun', keywords: 'day morning weather' },
  { emoji: '🌙', label: 'Crescent Moon', keywords: 'night sleep evening' },
  { emoji: '🌈', label: 'Rainbow', keywords: 'color rainbow creative' },
  { emoji: '📦', label: 'Package', keywords: 'box delivery shipping release' },
  { emoji: '🎁', label: 'Wrapped Gift', keywords: 'gift present wishlist' },
  { emoji: '🛒', label: 'Shopping Cart', keywords: 'shopping groceries list' },
  { emoji: '🧭', label: 'Compass', keywords: 'explore guide navigation' },
  { emoji: '🧩', label: 'Puzzle Piece', keywords: 'plugin extension module' },
  { emoji: '🔮', label: 'Crystal Ball', keywords: 'future roadmap vision' },
  { emoji: '🗑️', label: 'Wastebasket', keywords: 'trash delete archive' },
];

export function searchEmojiCatalog(query: string): readonly EmojiCatalogItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return EMOJI_CATALOG;
  return EMOJI_CATALOG.filter(
    (item) =>
      item.emoji.includes(q) ||
      item.label.toLowerCase().includes(q) ||
      item.keywords.toLowerCase().includes(q),
  );
}

const RECENT_ICONS_STORAGE_KEY = 'pocketagent.notes.recentIcons.v1';
const MAX_RECENT_ICONS = 16;

export function loadRecentIcons(iconizeSeed: readonly string[] = []): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  try {
    const raw = localStorage.getItem(RECENT_ICONS_STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim() && !seen.has(item.trim())) {
            seen.add(item.trim());
            out.push(item.trim());
          }
        }
      }
    }
  } catch {
    // Ignore storage unavailability.
  }
  for (const seed of iconizeSeed) {
    const trimmed = seed.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out.slice(0, MAX_RECENT_ICONS);
}

export function recordRecentIcon(iconId: string): string[] {
  const trimmed = iconId.trim();
  if (!trimmed) return loadRecentIcons();
  const prev = loadRecentIcons();
  const next = [trimmed, ...prev.filter((id) => id !== trimmed)].slice(0, MAX_RECENT_ICONS);
  try {
    localStorage.setItem(RECENT_ICONS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage unavailability.
  }
  return next;
}

export const ICON_COLOR_SWATCHES: readonly { label: string; value: string }[] = [
  { label: 'Red', value: '#e5484d' },
  { label: 'Orange', value: '#f76b15' },
  { label: 'Amber', value: '#ffb224' },
  { label: 'Green', value: '#30a46c' },
  { label: 'Teal', value: '#12a594' },
  { label: 'Blue', value: '#3b82f6' },
  { label: 'Indigo', value: '#6366f1' },
  { label: 'Purple', value: '#8e4ec6' },
  { label: 'Pink', value: '#e93d82' },
  { label: 'Gray', value: '#8b8d98' },
];

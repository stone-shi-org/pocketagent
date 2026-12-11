/**
 * Shared Windows-safe filename and segment validation helpers (PA-195, PA-270).
 *
 * Enforced across all platforms (not gated to win32) because attachment files,
 * note vaults, and exported skill directories are routinely synced to or
 * opened on Windows, and zero legitimate filenames require NTFS-forbidden
 * characters, reserved device names, or trailing dots/spaces.
 */

/**
 * Windows NTFS / Win32 reserved device names (case-insensitive, with or
 * without an extension or trailing `$`). Includes `CON`, `PRN`, `AUX`, `NUL`,
 * `COM0`-`COM9` (and superscript digits), `LPT0`-`LPT9` (and superscript digits),
 * plus `CONIN$` and `CONOUT$` (PA-195).
 */
export const WINDOWS_RESERVED_DEVICE_NAME_RE =
  /^(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/** Characters forbidden in Windows filenames (C0/C1 controls + `<>:"/\|?*`). */
export const WINDOWS_FORBIDDEN_FILENAME_CHARS_RE = /[\u0000-\u001F\u007F-\u009F<>:"/\\|?*]/;

/**
 * True when a single filename or path segment hits a Windows reserved device
 * name (comparing the stem before the first `.`, since `CON.txt` and
 * `CON.tar.gz` both resolve to the `CON` device in Win32 APIs).
 */
export function isWindowsReservedFilename(name: string): boolean {
  const firstDot = name.indexOf('.');
  const stem = (firstDot >= 0 ? name.slice(0, firstDot) : name).trim();
  return stem.length > 0 && WINDOWS_RESERVED_DEVICE_NAME_RE.test(stem);
}

/**
 * Escapes a Windows reserved device stem (before the first `.`) by appending
 * `suffix` (default `'_'`). Returns `name` unchanged when not reserved.
 */
export function escapeWindowsReservedFilename(name: string, suffix = '_'): string {
  const firstDot = name.indexOf('.');
  const stem = (firstDot >= 0 ? name.slice(0, firstDot) : name).trim();
  if (!stem || !WINDOWS_RESERVED_DEVICE_NAME_RE.test(stem)) return name;
  const rest = firstDot >= 0 ? name.slice(firstDot) : '';
  return `${stem}${suffix}${rest}`;
}

/**
 * True when a single filename or directory segment is unsafe on Windows:
 * empty, `.` or `..`, contains control or forbidden characters (`<>:"/\|?*`),
 * ends with a dot or whitespace, or names a reserved device (with or without
 * an extension).
 */
export function hasWindowsUnsafeFilenameSegment(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..') return true;
  if (WINDOWS_FORBIDDEN_FILENAME_CHARS_RE.test(segment)) return true;
  if (/[.\s]$/.test(segment)) return true;
  return isWindowsReservedFilename(segment);
}

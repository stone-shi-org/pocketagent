import { describe, expect, it } from 'vitest';
import {
  appendTimestampedCapture,
  buildInboxCaptureContent,
  buildInboxCaptureRelPath,
  expandObsidianTemplate,
  findDisallowedFolderSegment,
  formatMomentDate,
  resolveDailyNoteRelPath,
  resolveInboxCaptureFolder,
  resolveLocalDateParts,
  sanitizeNoteFilenameSegment,
  validateCaptureFolderPath,
  validateDailyNoteDestination,
  validateInboxCaptureFolder,
  type LocalDateParts,
} from '@pocketagent/protocol';

describe('PA-195 (Notes 8): daily note, template, inbox, and timestamp append helpers', () => {
  const sampleParts: LocalDateParts = {
    year: 2026,
    month: 11,
    day: 3,
    hour: 9,
    minute: 5,
    second: 42,
    dayOfWeek: 2, // Tuesday
    epochMs: Date.UTC(2026, 10, 3, 17, 5, 42, 789), // 09:05:42.789 UTC-8
    offsetMinutes: -480,
  };

  describe('resolveLocalDateParts', () => {
    it('resolves across midnight cleanly for IANA timezones without 24:xx midnight bug', () => {
      // 2026-11-30T08:05:12Z is:
      // - 2026-11-30 08:05:12 in UTC
      // - 2026-11-30 00:05:12 in America/Los_Angeles (PST = UTC-8)
      // - 2026-11-29 22:05:12 in Pacific/Honolulu (HST = UTC-10)
      const instant = new Date('2026-11-30T08:05:12.000Z');

      const la = resolveLocalDateParts(instant, { timeZone: 'America/Los_Angeles' });
      expect(la).toEqual({
        year: 2026,
        month: 11,
        day: 30,
        hour: 0,
        minute: 5,
        second: 12,
        dayOfWeek: 1, // Monday
        epochMs: instant.getTime(),
        offsetMinutes: -480,
      });

      const honolulu = resolveLocalDateParts(instant, { timeZone: 'Pacific/Honolulu' });
      expect(honolulu).toEqual({
        year: 2026,
        month: 11,
        day: 29,
        hour: 22,
        minute: 5,
        second: 12,
        dayOfWeek: 0, // Sunday
        epochMs: instant.getTime(),
        offsetMinutes: -600,
      });
    });

    it('falls back to timezoneOffsetMinutes when timeZone is omitted or invalid', () => {
      const instant = new Date('2026-11-30T07:30:00.000Z');
      // UTC-8 (-480 min) => 2026-11-29 23:30:00
      const parts = resolveLocalDateParts(instant, {
        timeZone: 'Invalid/Not_A_Zone',
        timezoneOffsetMinutes: -480,
      });
      expect(parts).toEqual({
        year: 2026,
        month: 11,
        day: 29,
        hour: 23,
        minute: 30,
        second: 0,
        dayOfWeek: 0,
        epochMs: instant.getTime(),
        offsetMinutes: -480,
      });
    });
  });

  describe('formatMomentDate', () => {
    it('formats Obsidian Daily Notes Moment.js date, weekday, week, and time tokens', () => {
      expect(formatMomentDate('YYYY-MM-DD', sampleParts)).toBe('2026-11-03');
      expect(formatMomentDate('YY/M/D (Do)', sampleParts)).toBe('26/11/3 (3rd)');
      expect(formatMomentDate('MMMM MMM dddd ddd dd d E', sampleParts)).toBe(
        'November Nov Tuesday Tue Tu 2 2',
      );
      expect(formatMomentDate('YYYY/[Q]Q/[W]WW/YYYY-MM-DD', sampleParts)).toBe(
        '2026/Q4/W45/2026-11-03',
      );
      expect(formatMomentDate('HH:mm:ss hh:mm A a', sampleParts)).toBe('09:05:42 09:05 AM am');
      expect(formatMomentDate('GGGG-[W]WW [literal YYYY]', sampleParts)).toBe('2026-W45 literal YYYY');
      expect(formatMomentDate('DDDD DDD', sampleParts)).toBe('307 307');
    });

    it('formats extended Moment tokens (gggg, ww, Mo, DDDo, Wo, Qo, LL, X, x, Z, ZZ, kk, SSS)', () => {
      expect(formatMomentDate('gggg-[W]ww (wo/w) gg', sampleParts)).toBe('2026-W45 (45th/45) 26');
      expect(formatMomentDate('Mo DDDo Wo Qo do e', sampleParts)).toBe('11th 307th 45th 4th 2nd 2');
      expect(formatMomentDate('LL', sampleParts)).toBe('November 3, 2026');
      expect(formatMomentDate('ll', sampleParts)).toBe('Nov 3, 2026');
      expect(formatMomentDate('LLL', sampleParts)).toBe('November 3, 2026 9:05 AM');
      expect(formatMomentDate('LLLL', sampleParts)).toBe('Tuesday, November 3, 2026 9:05 AM');
      expect(formatMomentDate('L l LT LTS', sampleParts)).toBe('11/03/2026 11/3/2026 9:05 AM 9:05:42 AM');
      expect(formatMomentDate('X x', sampleParts)).toBe(
        `${Math.floor(sampleParts.epochMs! / 1000)} ${sampleParts.epochMs}`,
      );
      expect(formatMomentDate('Z ZZ kk k SSS SS S', sampleParts)).toBe('-08:00 -0800 09 9 789 78 7');
      // Midnight `kk`/`k` is 24 in Moment.js.
      expect(formatMomentDate('kk k', { ...sampleParts, hour: 0 })).toBe('24 24');

      // Year-boundary difference between Moment `en` locale week (`gggg-[W]ww`, Sunday start, Jan 1 in week 1)
      // and ISO week (`GGGG-[W]WW`, Monday start, Jan 4 in week 1) on Thu Dec 31, 2026:
      const dec31 = resolveLocalDateParts(new Date('2026-12-31T12:00:00.000Z'), { timeZone: 'UTC' });
      expect(formatMomentDate('gggg-[W]ww', dec31)).toBe('2027-W01');
      expect(formatMomentDate('GGGG-[W]WW', dec31)).toBe('2026-W53');

      // Expanded 6-digit year (`YYYYYY`) and era (`N`..`NNNNN`) tokens:
      expect(formatMomentDate('YYYYYY N NN NNN NNNN NNNNN', sampleParts)).toBe(
        '+002026 AD AD AD Anno Domini AD',
      );
      expect(formatMomentDate('YYYYYY N NNNN', { ...sampleParts, year: -44 })).toBe(
        '-000044 BC Before Christ',
      );
    });

    it('formats ordinal edge cases (1st, 2nd, 3rd, 11th, 12th, 13th, 21st, 31st)', () => {
      const mk = (day: number): LocalDateParts => ({ ...sampleParts, day });
      expect(formatMomentDate('Do', mk(1))).toBe('1st');
      expect(formatMomentDate('Do', mk(2))).toBe('2nd');
      expect(formatMomentDate('Do', mk(3))).toBe('3rd');
      expect(formatMomentDate('Do', mk(11))).toBe('11th');
      expect(formatMomentDate('Do', mk(12))).toBe('12th');
      expect(formatMomentDate('Do', mk(13))).toBe('13th');
      expect(formatMomentDate('Do', mk(21))).toBe('21st');
      expect(formatMomentDate('Do', mk(31))).toBe('31st');
    });
  });

  describe('resolveDailyNoteRelPath', () => {
    it('defaults to YYYY-MM-DD.md at vault root when .obsidian/daily-notes.json is missing', () => {
      expect(resolveDailyNoteRelPath(null, sampleParts)).toEqual({
        relPath: '2026-11-03.md',
        title: '2026-11-03',
        folder: '',
        format: 'YYYY-MM-DD',
      });
    });

    it('honors custom folder and nested folder format strings', () => {
      expect(
        resolveDailyNoteRelPath(
          { folder: 'Journal/Daily', format: 'YYYY/MM/YYYY-MM-DD', template: 'Templates/Daily' },
          sampleParts,
        ),
      ).toEqual({
        relPath: 'Journal/Daily/2026/11/2026-11-03.md',
        title: '2026-11-03',
        folder: 'Journal/Daily/2026/11',
        format: 'YYYY/MM/YYYY-MM-DD',
      });
    });

    it('sanitizes traversal, protected, and hidden dot-folder segments without rewriting .daily to daily/', () => {
      const res = resolveDailyNoteRelPath(
        { folder: '../.obsidian', format: '.git/YYYY-MM-DD', template: '' },
        sampleParts,
      );
      expect(res.relPath).toBe('2026-11-03.md');
      expect(res.folder).toBe('');

      const dotFolder = resolveDailyNoteRelPath(
        { folder: '.daily', format: 'YYYY-MM-DD', template: '' },
        sampleParts,
      );
      expect(dotFolder.folder).toBe('');
      expect(dotFolder.relPath).toBe('2026-11-03.md');
    });
  });

  describe('expandObsidianTemplate', () => {
    it('expands {{title}}, {{date}}, {{date:FORMAT}}, {{time}}, and {{time:FORMAT}} preserving CRLF', () => {
      const template = '---\r\ndate: {{date:YYYY-MM-DD}}\r\ncreated: {{time:HH:mm:ss}}\r\n---\r\n# {{title}} ({{date:dddd}})\r\nCaptured at {{time}} — {{date}}\r\n';
      const expanded = expandObsidianTemplate(template, {
        title: '2026-11-03',
        format: 'YYYY-MM-DD',
        parts: sampleParts,
      });
      expect(expanded).toBe(
        '---\r\ndate: 2026-11-03\r\ncreated: 09:05:42\r\n---\r\n# 2026-11-03 (Tuesday)\r\nCaptured at 09:05 — 2026-11-03\r\n',
      );
    });
  });

  describe('appendTimestampedCapture', () => {
    it('starts cleanly on an empty note', () => {
      expect(
        appendTimestampedCapture('', {
          timestampLabel: '09:05',
          text: 'Buy coffee beans',
        }),
      ).toBe('## 09:05\n\nBuy coffee beans\n');
    });

    it('preserves existing LF bytes verbatim and adds clean blank-line spacing', () => {
      const existing = '# 2026-11-03\n\n- Existing task';
      expect(
        appendTimestampedCapture(existing, {
          timestampLabel: '14:22',
          text: 'Call dentist\nPick up parcel',
          embedLines: ['![[receipt_20261103.jpg]]'],
        }),
      ).toBe(
        '# 2026-11-03\n\n- Existing task\n\n## 14:22\n\nCall dentist\nPick up parcel\n\n![[receipt_20261103.jpg]]\n',
      );
    });

    it('preserves CRLF endings and supports attachment-only captures', () => {
      const existing = '# 2026-11-03\r\n';
      expect(
        appendTimestampedCapture(existing, {
          timestampLabel: '18:00',
          text: '',
          embedLines: ['![[whiteboard.png]]'],
        }),
      ).toBe('# 2026-11-03\r\n\r\n## 18:00\r\n\r\n![[whiteboard.png]]\r\n');
    });
    it('preserves BOM-only and blank-line notes verbatim when appending', () => {
      const bomOnly = '\uFEFF';
      const afterBom = appendTimestampedCapture(bomOnly, {
        timestampLabel: '09:05',
        text: 'After BOM',
      });
      expect(afterBom).toBe('\uFEFF## 09:05\n\nAfter BOM\n');
      expect(afterBom.startsWith(bomOnly)).toBe(true);

      const bomCrlf = '\uFEFF\r\n';
      const afterBomCrlf = appendTimestampedCapture(bomCrlf, {
        timestampLabel: '09:05',
        text: 'Windows BOM',
      });
      expect(afterBomCrlf).toBe('\uFEFF\r\n\r\n## 09:05\r\n\r\nWindows BOM\r\n');
      expect(afterBomCrlf.startsWith(bomCrlf)).toBe(true);

      const blankLines = '\n\n';
      const afterBlank = appendTimestampedCapture(blankLines, {
        timestampLabel: '09:05',
        text: 'Keep leading lines',
      });
      expect(afterBlank).toBe('\n\n## 09:05\n\nKeep leading lines\n');
      expect(afterBlank.startsWith(blankLines)).toBe(true);
    });
  });

  describe('inbox capture helpers', () => {
    it('builds timestamped or titled paths inside inboxDir using unified folder sanitization and rejects traversal', () => {
      expect(resolveInboxCaptureFolder('Inbox: phone')).toBe('Inbox- phone');
      expect(resolveInboxCaptureFolder('.hidden-inbox')).toBe('inbox');

      expect(buildInboxCaptureRelPath('inbox', { parts: sampleParts })).toBe(
        'inbox/2026-11-03 09-05-42.md',
      );
      expect(
        buildInboxCaptureRelPath('00 Inbox/Mobile', {
          title: 'Project: Alpha/Beta?',
          parts: sampleParts,
          disambiguator: '2',
        }),
      ).toBe('00 Inbox/Mobile/Project- Alpha-Beta- 2.md');
      expect(
        buildInboxCaptureRelPath('Inbox: phone', {
          title: 'Quick idea',
          parts: sampleParts,
        }),
      ).toBe('Inbox- phone/Quick idea.md');
      expect(buildInboxCaptureRelPath('../.obsidian', { parts: sampleParts })).toBe(
        'inbox/2026-11-03 09-05-42.md',
      );
    });

    it('avoids Windows reserved device names (CON, CONIN$, CONOUT$, PRN, AUX, NUL, COM1-9, LPT1-9)', () => {
      for (const reserved of ['CON', 'CONIN$', 'CONOUT$', 'prn', 'AUX', 'Nul', 'COM1', 'LPT9']) {
        const seg = sanitizeNoteFilenameSegment(reserved);
        expect(seg).toBe(`${reserved}_`);
        expect(
          buildInboxCaptureRelPath('inbox', { title: reserved, parts: sampleParts }),
        ).toBe(`inbox/${reserved}_.md`);
      }
      expect(
        buildInboxCaptureRelPath('inbox', { title: 'con.notes', parts: sampleParts }),
      ).toBe('inbox/con_.notes.md');
      expect(
        buildInboxCaptureRelPath('inbox', { title: 'conin$.txt', parts: sampleParts }),
      ).toBe('inbox/conin$_.txt.md');
      expect(
        buildInboxCaptureRelPath('inbox', { title: 'Conference', parts: sampleParts }),
      ).toBe('inbox/Conference.md');

      expect(findDisallowedFolderSegment('.daily')).toBe('.daily');
      expect(findDisallowedFolderSegment('Journal/.hidden')).toBe('.hidden');
      expect(findDisallowedFolderSegment('.inbox')).toBe('.inbox');
      expect(findDisallowedFolderSegment('../outside')).toBe('..');
      expect(findDisallowedFolderSegment('')).toBeNull();
      expect(findDisallowedFolderSegment('/')).toBeNull();
      expect(findDisallowedFolderSegment('.')).toBeNull();
      expect(findDisallowedFolderSegment('Inbox: phone')).toBeNull();

      // Segments consisting solely of OS-forbidden/control/dot/whitespace chars sanitize to empty.
      expect(sanitizeNoteFilenameSegment('***')).toBe('');
      expect(sanitizeNoteFilenameSegment('???')).toBe('');
      expect(sanitizeNoteFilenameSegment('\u0001\u0002')).toBe('');
      expect(sanitizeNoteFilenameSegment('---')).toBe('---');
      expect(sanitizeNoteFilenameSegment('Inbox: phone')).toBe('Inbox- phone');
      expect(sanitizeNoteFilenameSegment('a.txt:hidden')).toBe('a.txt-hidden');
      expect(sanitizeNoteFilenameSegment('b.txt.')).toBe('b.txt');
      expect(sanitizeNoteFilenameSegment('b.txt. . ')).toBe('b.txt');

      // Shared folder and daily-format validators refuse hidden segments AND empty-sanitizing names.
      expect(validateCaptureFolderPath('***', { allowEmpty: false })).toEqual({
        ok: false,
        reason: 'empty_segment',
        segment: '***',
      });
      expect(validateCaptureFolderPath('/', { allowEmpty: true })).toEqual({
        ok: true,
        segments: [],
        folder: '',
      });
      expect(validateInboxCaptureFolder('***').ok).toBe(false);
      expect(validateInboxCaptureFolder('.inbox').ok).toBe(false);
      expect(validateInboxCaptureFolder('/').ok).toBe(false);
      expect(validateInboxCaptureFolder('Inbox: phone')).toEqual({ ok: true, folder: 'Inbox- phone' });

      const hiddenFormat = validateDailyNoteDestination(
        { folder: 'Daily', format: '[.journal]/YYYY-MM-DD', template: '' },
        sampleParts,
      );
      expect(hiddenFormat.ok).toBe(false);
      if (!hiddenFormat.ok) expect(hiddenFormat.error).toMatch(/\.journal/);

      const emptyFormatSeg = validateDailyNoteDestination(
        { folder: 'Daily', format: '[***]/YYYY-MM-DD', template: '' },
        sampleParts,
      );
      expect(emptyFormatSeg.ok).toBe(false);

      const emptyDailyFolder = validateDailyNoteDestination(
        { folder: '***', format: 'YYYY-MM-DD', template: '' },
        sampleParts,
      );
      expect(emptyDailyFolder.ok).toBe(false);
    });

    it('formats inbox note content cleanly for text + embeds', () => {
      expect(
        buildInboxCaptureContent({
          text: 'Idea about search ranking',
          embedLines: ['![[sketch.png]]', '![[spec.pdf]]'],
        }),
      ).toBe('Idea about search ranking\n\n![[sketch.png]]\n![[spec.pdf]]\n');
    });
  });
});

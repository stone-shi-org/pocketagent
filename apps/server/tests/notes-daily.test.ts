import { describe, expect, it } from 'vitest';
import {
  appendTimestampedCapture,
  buildInboxCaptureContent,
  buildInboxCaptureRelPath,
  expandObsidianTemplate,
  formatMomentDate,
  resolveDailyNoteRelPath,
  resolveLocalDateParts,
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

    it('sanitizes traversal or protected segments and falls back safely', () => {
      const res = resolveDailyNoteRelPath(
        { folder: '../.obsidian', format: '.git/YYYY-MM-DD', template: '' },
        sampleParts,
      );
      expect(res.relPath).toBe('2026-11-03.md');
      expect(res.folder).toBe('');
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
  });

  describe('inbox capture helpers', () => {
    it('builds timestamped or titled paths inside inboxDir and rejects traversal', () => {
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
      expect(buildInboxCaptureRelPath('../.obsidian', { parts: sampleParts })).toBe(
        'inbox/2026-11-03 09-05-42.md',
      );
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

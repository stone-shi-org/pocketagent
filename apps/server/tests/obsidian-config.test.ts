import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_OBSIDIAN_VAULT_CONFIG,
  isObsidianPath,
  readObsidianVaultConfig,
} from '../src/notes/obsidian-config.js';

describe('obsidian-config (PA-188)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-obsidian-cfg-')));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('isObsidianPath', () => {
    it('detects .obsidian at root, nested, or mixed-case segments', () => {
      expect(isObsidianPath('.obsidian')).toBe(true);
      expect(isObsidianPath('.obsidian/app.json')).toBe(true);
      expect(isObsidianPath('sub/.obsidian/workspace.json')).toBe(true);
      expect(isObsidianPath('.OBSIDIAN/app.json')).toBe(true);
      expect(isObsidianPath('.Obsidian\\app.json')).toBe(true);
    });

    it('allows normal paths and files merely mentioning obsidian', () => {
      expect(isObsidianPath('obsidian.md')).toBe(false);
      expect(isObsidianPath('notes/.obsidian-guide.md')).toBe(false);
      expect(isObsidianPath('folder/sub/note.md')).toBe(false);
    });
  });

  describe('readObsidianVaultConfig', () => {
    it('returns safe defaults when .obsidian does not exist', () => {
      expect(readObsidianVaultConfig(tmpDir)).toEqual(DEFAULT_OBSIDIAN_VAULT_CONFIG);
      // Must not create .obsidian/ when absent.
      expect(fs.existsSync(path.join(tmpDir, '.obsidian'))).toBe(false);
    });

    it('parses app.json and daily-notes.json accurately', () => {
      const obsDir = path.join(tmpDir, '.obsidian');
      fs.mkdirSync(obsDir);
      fs.writeFileSync(
        path.join(obsDir, 'app.json'),
        JSON.stringify({
          newFileLocation: 'folder',
          newFileFolderPath: 'Inbox/Notes',
          attachmentFolderPath: './assets',
          useMarkdownLinks: true,
        }),
      );
      fs.writeFileSync(
        path.join(obsDir, 'daily-notes.json'),
        JSON.stringify({
          folder: 'Daily',
          format: 'YYYY/MM/YYYY-MM-DD',
          template: 'Templates/Daily',
        }),
      );

      expect(readObsidianVaultConfig(tmpDir)).toEqual({
        newFileLocation: 'folder',
        newFileFolderPath: 'Inbox/Notes',
        attachmentFolderPath: './assets',
        linkStyle: 'markdown',
        dailyNotes: {
          folder: 'Daily',
          format: 'YYYY/MM/YYYY-MM-DD',
          template: 'Templates/Daily',
        },
      });
    });

    it('supports "." and vault-relative attachmentFolderPath and defaults linkStyle to wikilink', () => {
      const obsDir = path.join(tmpDir, '.obsidian');
      fs.mkdirSync(obsDir);
      fs.writeFileSync(
        path.join(obsDir, 'app.json'),
        JSON.stringify({
          newFileLocation: 'current',
          attachmentFolderPath: '.',
          useMarkdownLinks: false,
        }),
      );

      expect(readObsidianVaultConfig(tmpDir)).toEqual({
        newFileLocation: 'current',
        newFileFolderPath: '',
        attachmentFolderPath: '.',
        linkStyle: 'wikilink',
        dailyNotes: null,
      });

      fs.writeFileSync(
        path.join(obsDir, 'app.json'),
        JSON.stringify({
          attachmentFolderPath: '/Attachments/Media/',
        }),
      );
      expect(readObsidianVaultConfig(tmpDir).attachmentFolderPath).toBe('Attachments/Media');
    });

    it('sanitizes path traversal and .obsidian targets in config values', () => {
      const obsDir = path.join(tmpDir, '.obsidian');
      fs.mkdirSync(obsDir);
      fs.writeFileSync(
        path.join(obsDir, 'app.json'),
        JSON.stringify({
          newFileLocation: 'invalid-mode',
          newFileFolderPath: '../outside',
          attachmentFolderPath: '.obsidian/attachments',
        }),
      );
      fs.writeFileSync(
        path.join(obsDir, 'daily-notes.json'),
        JSON.stringify({
          folder: '../../etc',
          format: '',
          template: '.obsidian/secret',
        }),
      );

      expect(readObsidianVaultConfig(tmpDir)).toEqual({
        newFileLocation: 'root',
        newFileFolderPath: '',
        attachmentFolderPath: '',
        linkStyle: 'wikilink',
        dailyNotes: {
          folder: '',
          format: 'YYYY-MM-DD',
          template: '',
        },
      });

      // Hidden dot-folders (e.g. `.daily`) are rejected rather than stripped to `daily`.
      fs.writeFileSync(
        path.join(obsDir, 'daily-notes.json'),
        JSON.stringify({
          folder: '.daily',
          format: 'YYYY-MM-DD',
          template: '',
        }),
      );
      expect(readObsidianVaultConfig(tmpDir).dailyNotes?.folder).toBe('');
    });

    it('falls back to defaults on malformed JSON or symlinked app.json', () => {
      const obsDir = path.join(tmpDir, '.obsidian');
      fs.mkdirSync(obsDir);
      fs.writeFileSync(path.join(obsDir, 'app.json'), '{not valid json');
      expect(readObsidianVaultConfig(tmpDir)).toEqual(DEFAULT_OBSIDIAN_VAULT_CONFIG);

      // Symlinked app.json is refused via O_NOFOLLOW.
      const outside = path.join(os.tmpdir(), `pa-obs-outside-${Date.now()}.json`);
      fs.writeFileSync(outside, JSON.stringify({ useMarkdownLinks: true }));
      try {
        fs.unlinkSync(path.join(obsDir, 'app.json'));
        fs.symlinkSync(outside, path.join(obsDir, 'app.json'));
        expect(readObsidianVaultConfig(tmpDir)).toEqual(DEFAULT_OBSIDIAN_VAULT_CONFIG);
      } finally {
        fs.rmSync(outside, { force: true });
      }
    });
  });
});

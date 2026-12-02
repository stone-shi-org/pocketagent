import { describe, expect, it } from 'vitest';
import {
  computeDerivedVaultFolder,
  joinVaultPath,
  splitVaultPath,
  trimTrailingSlashes,
} from './vault-path.js';

describe('vault-path helpers', () => {
  it('trims trailing slashes while preserving root', () => {
    expect(trimTrailingSlashes('/home/me/Notes///')).toBe('/home/me/Notes');
    expect(trimTrailingSlashes('/')).toBe('/');
    expect(trimTrailingSlashes('')).toBe('');
  });

  it('joins parent and folder segment cleanly', () => {
    expect(joinVaultPath('/home/me/Notes', 'Personal-Notes')).toBe('/home/me/Notes/Personal-Notes');
    expect(joinVaultPath('/home/me/Notes/', 'Personal-Notes')).toBe('/home/me/Notes/Personal-Notes');
    expect(joinVaultPath('~/Notes', 'work')).toBe('~/Notes/work');
    expect(joinVaultPath('/', 'vault')).toBe('/vault');
  });

  it('splits full vault folder paths into parentDir and folderName', () => {
    expect(splitVaultPath('/home/me/Notes/Personal-Notes')).toEqual({
      parentDir: '/home/me/Notes',
      folderName: 'Personal-Notes',
    });
    expect(splitVaultPath('/home/me/Notes/Personal-Notes/')).toEqual({
      parentDir: '/home/me/Notes',
      folderName: 'Personal-Notes',
    });
    expect(splitVaultPath('~/Notes/work')).toEqual({
      parentDir: '~/Notes',
      folderName: 'work',
    });
    expect(splitVaultPath('~/work')).toEqual({
      parentDir: '~',
      folderName: 'work',
    });
    expect(splitVaultPath('/work')).toEqual({
      parentDir: '/',
      folderName: 'work',
    });
  });

  it('rejects incomplete or invalid vault folder paths when splitting', () => {
    expect(splitVaultPath('')).toBeNull();
    expect(splitVaultPath('/')).toBeNull();
    expect(splitVaultPath('~')).toBeNull();
    expect(splitVaultPath('just-a-folder')).toBeNull();
    expect(splitVaultPath('/home/me/..')).toBeNull();
    expect(splitVaultPath('/home/me/.')).toBeNull();
  });

  it('computes derived vault folder names consistently for new and clone modes', () => {
    expect(computeDerivedVaultFolder('new', 'Personal Notes', '')).toBe('Personal-Notes');
    expect(computeDerivedVaultFolder('new', '   ', '')).toBe('');
    expect(computeDerivedVaultFolder('clone', '', 'git@github.com:user/my-vault.git')).toBe('my-vault');
    expect(computeDerivedVaultFolder('clone', '', 'https://example.com/org/team-notes/')).toBe('team-notes');
    expect(computeDerivedVaultFolder('clone', 'Ignored', '')).toBe('');
  });
});

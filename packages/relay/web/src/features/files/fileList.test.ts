import { describe, expect, it } from 'vitest';
import {
  filterFsEntries,
  imageMimeForName,
  isImageFileName,
  isPreviewableName,
  joinFsPath,
  parseBreadcrumbs,
  quoteShellPath,
} from './fileList';

describe('parseBreadcrumbs', () => {
  it('splits POSIX paths with parent step counts', () => {
    expect(parseBreadcrumbs('/home/user/project')).toEqual([
      { label: '/', path: '/', stepsUp: 3 },
      { label: 'home', path: '/home', stepsUp: 2 },
      { label: 'user', path: '/home/user', stepsUp: 1 },
      { label: 'project', path: '/home/user/project', stepsUp: 0 },
    ]);
    expect(parseBreadcrumbs('/')).toEqual([{ label: '/', path: '/', stepsUp: 0 }]);
  });

  it('splits Windows drive and UNC paths', () => {
    expect(parseBreadcrumbs('C:\\Users\\alice\\work')).toEqual([
      { label: 'C:\\', path: 'C:\\', stepsUp: 3 },
      { label: 'Users', path: 'C:\\Users', stepsUp: 2 },
      { label: 'alice', path: 'C:\\Users\\alice', stepsUp: 1 },
      { label: 'work', path: 'C:\\Users\\alice\\work', stepsUp: 0 },
    ]);
    expect(parseBreadcrumbs('C:\\')).toEqual([{ label: 'C:\\', path: 'C:\\', stepsUp: 0 }]);
    expect(parseBreadcrumbs('\\\\server\\share\\dir')).toEqual([
      { label: '\\\\server\\share', path: '\\\\server\\share', stepsUp: 1 },
      { label: 'dir', path: '\\\\server\\share\\dir', stepsUp: 0 },
    ]);
  });
});

describe('joinFsPath and quoteShellPath', () => {
  it('joins POSIX and Windows paths cleanly', () => {
    expect(joinFsPath('/home/user', 'a.txt')).toBe('/home/user/a.txt');
    expect(joinFsPath('/', 'etc')).toBe('/etc');
    expect(joinFsPath('C:\\Users\\alice', 'doc.md')).toBe('C:\\Users\\alice\\doc.md');
    expect(joinFsPath('C:\\', 'Windows')).toBe('C:\\Windows');
  });

  it('quotes shell paths safely across shell profiles', () => {
    expect(quoteShellPath('/home/user/plain.txt', 'posix')).toBe('/home/user/plain.txt');
    expect(quoteShellPath('/home/user/my file (1).txt', 'posix')).toBe(
      "'/home/user/my file (1).txt'",
    );
    expect(quoteShellPath("/tmp/it's $HOME; rm.txt", 'posix')).toBe(
      "'/tmp/it'\\''s $HOME; rm.txt'",
    );
    expect(quoteShellPath('C:\\Users\\alice\\my file.txt', 'powershell')).toBe(
      "'C:\\Users\\alice\\my file.txt'",
    );
    expect(quoteShellPath("C:\\Users\\o'connor\\a.txt", 'powershell')).toBe(
      "'C:\\Users\\o''connor\\a.txt'",
    );
    expect(quoteShellPath('C:\\Users\\alice\\my file.txt', 'cmd')).toBe(
      '"C:\\Users\\alice\\my file.txt"',
    );
  });
});

describe('filterFsEntries and image preview detection', () => {
  it('filters entries case-insensitively', () => {
    const entries = [
      { name: 'README.md', kind: 'file' as const, size: 10, mtimeMs: 1 },
      { name: 'src', kind: 'dir' as const, size: 0, mtimeMs: 2 },
      { name: 'photo.PNG', kind: 'file' as const, size: 20, mtimeMs: 3 },
    ];
    expect(filterFsEntries(entries, '')).toHaveLength(3);
    expect(filterFsEntries(entries, '  read  ').map((e) => e.name)).toEqual(['README.md']);
    expect(filterFsEntries(entries, '.png').map((e) => e.name)).toEqual(['photo.PNG']);
  });

  it('identifies all supported image extensions for preview', () => {
    for (const ext of ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg']) {
      expect(isImageFileName(`sample.${ext}`)).toBe(true);
      expect(isImageFileName(`SAMPLE.${ext.toUpperCase()}`)).toBe(true);
      expect(isPreviewableName(`sample.${ext}`)).toBe(true);
    }
    expect(isImageFileName('archive.zip')).toBe(false);
    expect(isPreviewableName('archive.zip')).toBe(false);
    expect(isImageFileName('notes.txt')).toBe(false);
    expect(isPreviewableName('notes.txt')).toBe(true);
    expect(imageMimeForName('diagram.SVG')).toBe('image/svg+xml');
    expect(imageMimeForName('pic.jpg')).toBe('image/jpeg');
  });
});

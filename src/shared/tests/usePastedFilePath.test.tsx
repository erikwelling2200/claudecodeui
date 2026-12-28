import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const statFile = vi.fn();
vi.mock('@/shared/api', () => ({ api: { statFile: (...args: unknown[]) => statFile(...args) } }));

import { parsePastedPath, usePastedFilePath } from '@/shared/hooks/usePastedFilePath';

describe('parsePastedPath', () => {
  it.each([
    ['C:\\Tools\\notes.md', 'C:\\Tools\\notes.md'],
    ['  "C:\\Program Files\\app\\config.json"  ', 'C:\\Program Files\\app\\config.json'],
    ['/home/me/.config/app.toml', '/home/me/.config/app.toml'],
    ['file:///C:/Tools/my%20notes.md', 'C:/Tools/my notes.md'],
    ['file:///home/me/a.txt', '/home/me/a.txt'],
  ])('reads %s as an absolute path', (query, expected) => {
    expect(parsePastedPath(query)).toBe(expected);
  });

  it.each(['notes.md', 'src/app.ts', '', 'C:'])('ignores %s', (query) => {
    expect(parsePastedPath(query)).toBeNull();
  });
});

describe('usePastedFilePath', () => {
  beforeEach(() => statFile.mockReset());

  it('returns the file the server confirms', async () => {
    statFile.mockResolvedValue(new Response(JSON.stringify({ path: 'C:\\Tools\\notes.md', modifiedAt: 1, size: 2 })));
    const { result } = renderHook(() => usePastedFilePath('p1', null, 'C:\\Tools\\notes.md', true));
    await waitFor(() => expect(result.current).toEqual({ path: 'C:\\Tools\\notes.md', name: 'notes.md' }));
    expect(statFile).toHaveBeenCalledWith('p1', 'C:\\Tools\\notes.md', null);
  });

  it('returns nothing for a path the server cannot read', async () => {
    statFile.mockResolvedValue(new Response('{}', { status: 404 }));
    const { result } = renderHook(() => usePastedFilePath('p1', null, 'C:\\missing.md', true));
    await waitFor(() => expect(statFile).toHaveBeenCalled());
    expect(result.current).toBeNull();
  });

  it('does not ask the server about a plain search term', () => {
    renderHook(() => usePastedFilePath('p1', null, 'notes', true));
    expect(statFile).not.toHaveBeenCalled();
  });
});

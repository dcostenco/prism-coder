import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { executeActions } from '../../src/darkfactory/actionExecutor.js';

// The executor gets the path rules of Windows, so this runs on every computer. The folders are a table, not real ones.
vi.mock('node:path', async original => {
  const { win32 } = await original<typeof import('node:path')>();
  return { ...win32, default: win32 };
});

const root = 'C:\\work\\project';
const spec = (path: string) => ({ objective: 'x', maxIterations: 1, workingDirectory: root, allowedWritePaths: [path], testCommand: 'npm test' }) as any;
const write = (path: string) => executeActions([{ type: 'WRITE_FILE', targetPath: path, content: 'new' }], spec(path), async () => true);

/** The project has the folders src and linked; opening a file ends the write, so nothing is created. */
function windows(linkedLeadsTo: string) {
  const folders = new Map([[root, root], [`${root}\\src`, `${root}\\src`], [`${root}\\linked`, linkedLeadsTo]]);
  vi.spyOn(fs, 'realpath').mockImplementation(async path => {
    const real = folders.get(String(path));
    if (!real) throw Object.assign(new Error(`not found: ${path}`), { code: 'ENOENT' });
    return real;
  });
  return vi.spyOn(fs, 'open').mockRejectedValue(new Error('the file was opened'));
}

describe('Factory file actions with Windows paths', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(['C:\\private', 'C:\\work\\project-old', 'D:\\private', '\\\\server\\share'])('refuses a new file in a linked folder that leads to %s', async place => {
    const open = windows(place);
    await expect(write('linked/new.txt')).rejects.toThrow('Action path escapes workingDirectory');
    expect(open).not.toHaveBeenCalled();
  });

  it.each(['new.txt', 'src/new.txt', 'src\\new.txt'])('still writes the new file %s inside the project', async path => {
    const open = windows('C:\\private');
    await expect(write(path)).rejects.toThrow('the file was opened');
    expect(open.mock.calls[0][0]).toBe(`${root}\\${path.replace('/', '\\')}`);
  });
});

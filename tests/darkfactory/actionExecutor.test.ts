import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { executeActions } from '../../src/darkfactory/actionExecutor.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

const setup = async () => { const dir = await mkdtemp(join(tmpdir(), 'factory-actions-')); await writeFile(join(dir, 'source.txt'), 'before\n'); return { dir, spec: { objective: 'x', maxIterations: 1, workingDirectory: dir, allowedWritePaths: ['source.txt'], testCommand: 'node --test source.test.cjs' } as any }; };

describe('Factory action executor', () => {
  it('writes and reads actual bounded workspace files', async () => {
    const { dir, spec } = await setup();
    const result = await executeActions([{ type: 'WRITE_FILE', targetPath: 'source.txt', content: 'after\n' }, { type: 'READ_FILE', targetPath: 'source.txt' }], spec, async () => true);
    expect(result.join('\n')).toContain('after'); expect(await readFile(join(dir, 'source.txt'), 'utf8')).toBe('after\n');
  });
  it('rejects a symlink target and invalid second action before writing', async () => {
    const { dir, spec } = await setup(); await symlink('/tmp', join(dir, 'link'));
    await expect(executeActions([{ type: 'WRITE_FILE', targetPath: 'source.txt', content: 'bad' }, { type: 'WRITE_FILE', targetPath: 'link/escape', content: 'bad' }], spec, async () => true)).rejects.toThrow();
    expect(await readFile(join(dir, 'source.txt'), 'utf8')).toBe('before\n');
  });
  it.each(['node --test -e x', 'cargo publish', 'npm test && echo bad'])('rejects unsafe test command %s', async command => {
    const { spec } = await setup(); spec.testCommand = command;
    await expect(executeActions([{ type: 'RUN_TEST', targetPath: 'source.test.cjs', command }], spec, async () => true)).rejects.toThrow();
  });
  it('fails closed when the pipeline stops before actions', async () => {
    const { spec } = await setup(); await expect(executeActions([{ type: 'WRITE_FILE', targetPath: 'source.txt', content: 'bad' }], spec, async () => false)).rejects.toThrow(/stopped/);
  });
  it('runs real passing and failing node tests and applies one-file patches', async () => {
    const { dir, spec } = await setup();
    await writeFile(join(dir, 'pass.test.cjs'), "const test=require('node:test');test('pass',()=>{});\n");
    spec.testCommand = 'node --test pass.test.cjs';
    expect((await executeActions([{ type: 'RUN_TEST', targetPath: '.', command: spec.testCommand }], spec, async () => true)).join()).toContain('passed');
    spec.testCommand = 'node --test missing.test.cjs';
    await expect(executeActions([{ type: 'RUN_TEST', targetPath: '.', command: spec.testCommand }], spec, async () => true)).rejects.toThrow(/failed/);
    await run('git', ['init'], { cwd: dir }); await run('git', ['add', 'source.txt'], { cwd: dir });
    const patch = 'diff --git a/source.txt b/source.txt\n--- a/source.txt\n+++ b/source.txt\n@@ -1 +1 @@\n-before\n+patched\n';
    spec.allowedWritePaths = ['source.txt'];
    expect((await executeActions([{ type: 'PATCH_FILE', targetPath: 'source.txt', patch }], spec, async () => true)).join()).toContain('ok');
    expect(await readFile(join(dir, 'source.txt'), 'utf8')).toBe('patched\n');
    await expect(executeActions([{ type: 'PATCH_FILE', targetPath: 'source.txt', patch: patch.replace('--- a/source.txt', 'rename from source.txt') }], spec, async () => true)).rejects.toThrow();
  });
  it.each([
    { place: 'outside any repository', repository: null, folder: '.' },
    { place: 'at the top of a repository', repository: '.', folder: '.' },
    { place: 'in a subfolder of a repository', repository: '.', folder: 'packages/app' },
    { place: 'in a subfolder of a repository this git cannot read', repository: '.', folder: 'packages/app', unreadable: true },
    // Windows allows no colon in a folder name.
    ...(process.platform === 'win32' ? [] : [{ place: 'in a subfolder below a folder with a colon', repository: 'run:1', folder: 'run:1/app' }]),
  ])('applies a patch when the working folder is $place', async ({ repository, folder, unreadable }: { repository: string | null; folder: string; unreadable?: boolean }) => {
    const { dir, spec } = await setup();
    spec.workingDirectory = join(dir, folder);
    await mkdir(spec.workingDirectory, { recursive: true }); await writeFile(join(spec.workingDirectory, 'source.txt'), 'before\n');
    if (repository) await run('git', ['init'], { cwd: join(dir, repository) });
    if (unreadable) for (const setting of [['extensions.fromanewergit', 'true'], ['core.repositoryformatversion', '1']]) await run('git', ['config', ...setting], { cwd: dir });
    const patchTo = (line: string) => executeActions([{ type: 'PATCH_FILE', targetPath: 'source.txt',
      patch: `diff --git a/source.txt b/source.txt\n--- a/source.txt\n+++ b/source.txt\n@@ -1 +1 @@\n-before\n+${line}\n` }], spec, async () => true);
    const result = await patchTo('patched').catch(String);
    // The same name at the top is outside the working folder.
    if (folder !== '.') expect(await readFile(join(dir, 'source.txt'), 'utf8')).toBe('before\n');
    expect(result).toEqual(['PATCH_FILE source.txt: ok']);
    expect(await readFile(join(spec.workingDirectory, 'source.txt'), 'utf8')).toBe('patched\n');
    await expect(patchTo('patched')).rejects.toThrow();
    await writeFile(join(spec.workingDirectory, 'source.txt'), 'before\n');
    await expect(patchTo('before')).rejects.toThrow(/changed nothing/);
  });
  it.each([
    { route: 'a second section that changes a file', second: '--- a/other.txt\n+++ b/other.txt\n@@ -1 +1 @@\n-keep\n+hijacked\n' },
    { route: 'a second section that creates a file', second: '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hijacked\n' },
    { route: 'a second section that deletes a file', second: '--- a/other.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-keep\n' },
    { route: 'copy lines', header: 'copy from source.txt\ncopy to new.txt\n' },
    { route: 'a rename line', header: 'rename to new.txt\n' },
    { route: 'old rename lines', header: 'rename old source.txt\nrename new new.txt\n' },
  ])('refuses a patch that reaches another file through $route', async ({ header = '', second = '' }: { header?: string; second?: string }) => {
    const { dir, spec } = await setup(); await writeFile(join(dir, 'other.txt'), 'keep\n');
    const patch = `diff --git a/source.txt b/source.txt\n--- a/source.txt\n+++ b/source.txt\n${header}@@ -1 +1 @@\n-before\n+patched\n${second}`;
    await expect(executeActions([{ type: 'PATCH_FILE', targetPath: 'source.txt', patch }], spec, async () => true)).rejects.toThrow(/single-file/);
    expect((await readdir(dir)).sort()).toEqual(['other.txt', 'source.txt']);
    expect(await readFile(join(dir, 'other.txt'), 'utf8')).toBe('keep\n');
    expect(await readFile(join(dir, 'source.txt'), 'utf8')).toBe('before\n');
  });
  it('refuses a patch path that leaves the working folder and comes back', async () => {
    const { dir, spec } = await setup();
    const targetPath = `../../${relative(join(dir, '../..'), dir)}/source.txt`;
    const patch = `diff --git a/${targetPath} b/${targetPath}\n--- a/${targetPath}\n+++ b/${targetPath}\n@@ -1 +1 @@\n-before\n+patched\n`;
    await expect(executeActions([{ type: 'PATCH_FILE', targetPath, patch }], spec, async () => true)).rejects.toThrow(/single-file/);
    expect(await readFile(join(dir, 'source.txt'), 'utf8')).toBe('before\n');
  });
  it.each([
    { when: 'right after the patch read the file', at: () => 2 },
    { when: 'just before the result is written', at: (checks: number) => checks },
  ])('keeps an edit that is saved $when', async ({ at }) => {
    const patch = 'diff --git a/source.txt b/source.txt\n--- a/source.txt\n+++ b/source.txt\n@@ -1 +1 @@\n-before\n+patched\n';
    const apply = async (editAt: number) => {
      const { dir, spec } = await setup(); const file = join(dir, 'source.txt'); let checks = 0;
      const result = await executeActions([{ type: 'PATCH_FILE', targetPath: 'source.txt', patch }], spec, async () => {
        if (++checks === editAt) await writeFile(file, 'edited by the user\n');
        return true;
      }, async () => true).catch(String);
      return { checks, result, text: await readFile(file, 'utf8') };
    };
    const undisturbed = await apply(0);
    expect(undisturbed).toMatchObject({ result: ['PATCH_FILE source.txt: ok'], text: 'patched\n' });
    const disturbed = await apply(at(undisturbed.checks));
    expect(disturbed.text).toBe('edited by the user\n');
    expect(disturbed.result).toMatch(/changed while the patch was prepared/);
  });
  it('applies a patch without a final newline', async () => {
    const { dir, spec } = await setup();
    const patch = 'diff --git a/source.txt b/source.txt\n--- a/source.txt\n+++ b/source.txt\n@@ -1 +1 @@\n-before\n+patched';
    await executeActions([{ type: 'PATCH_FILE', targetPath: 'source.txt', patch }], spec, async () => true);
    expect(await readFile(join(dir, 'source.txt'), 'utf8')).toBe('patched\n');
  });
  it.each([
    { fault: 'line counts that are too high', hunk: '@@ -1,4 +1,4 @@\n-before\n+patched\n', reason: /corrupt patch/ },
    { fault: 'a line the file does not have', hunk: '@@ -1 +1 @@\n-other\n+patched\n', reason: /patch does not apply/ },
  ])('says why git refused a patch with $fault', async ({ hunk, reason }) => {
    const { dir, spec } = await setup();
    const patch = `diff --git a/source.txt b/source.txt\n--- a/source.txt\n+++ b/source.txt\n${hunk}`;
    const error: Error = await executeActions([{ type: 'PATCH_FILE', targetPath: 'source.txt', patch }], spec, async () => true).then(() => new Error('applied'), e => e);
    expect(error.message).toMatch(/^PATCH_FILE failed: /); expect(error.message).toMatch(reason);
    expect(error.message).not.toContain('prism-patch-');
    expect(await readFile(join(dir, 'source.txt'), 'utf8')).toBe('before\n');
  });
  it('keeps the mode and the bytes of a patched file', async () => {
    const { dir, spec } = await setup(); const file = join(dir, 'source.txt');
    const rest = Buffer.concat([Buffer.from('k\nk\nk\n'), Buffer.from([0xff, 0xfe, 0x0d, 0x0a])]);
    await writeFile(file, Buffer.concat([Buffer.from('b\n'), rest])); await chmod(file, 0o755);
    const patch = 'diff --git a/source.txt b/source.txt\n--- a/source.txt\n+++ b/source.txt\n@@ -1,4 +1,4 @@\n-b\n+c\n k\n k\n k\n';
    await executeActions([{ type: 'PATCH_FILE', targetPath: 'source.txt', patch }], spec, async () => true);
    expect(await readFile(file)).toEqual(Buffer.concat([Buffer.from('c\n'), rest]));
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o755);
    expect(await readdir(dir)).toEqual(['source.txt']);
  });
  describe.each([{ system: 'as installed' }, { system: 'converting line endings, the default on Windows', autocrlf: true }])('with git $system', ({ autocrlf }) => {
    const path = process.env.PATH;
    afterEach(() => { process.env.PATH = path; });
    it.skipIf(autocrlf && process.platform === 'win32').each([
      { file: 'LF', before: 'a\nbefore\nz\n', end: '\n' },
      { file: 'CRLF', before: 'a\r\nbefore\r\nz\r\n', end: '\n' },
      { file: 'CRLF, and the patch too', before: 'a\r\nbefore\r\nz\r\n', end: '\r\n' },
      { file: 'mixed', before: 'a\nbefore\nz\r\n', end: '\n', last: '\r\n' },
    ])('keeps the line endings of a file: $file', async ({ before, end, last = end }) => {
      const { dir, spec } = await setup(); await writeFile(join(dir, 'source.txt'), before);
      if (autocrlf) {
        // Commands get only PATH, so the system setting comes in through a git of our own.
        const bin = await mkdtemp(join(tmpdir(), 'factory-git-')); await writeFile(join(bin, 'system'), '[core]\n\tautocrlf = true\n');
        const git = (await run('which', ['git'])).stdout.trim();
        await writeFile(join(bin, 'git'), `#!/bin/sh\nGIT_CONFIG_SYSTEM='${join(bin, 'system')}' exec '${git}' "$@"\n`, { mode: 0o755 });
        process.env.PATH = `${bin}:${path}`;
      }
      const patch = `diff --git a/source.txt b/source.txt\n--- a/source.txt\n+++ b/source.txt\n@@ -1,3 +1,3 @@\n a${end}-before${end}+patched${end} z${last}`;
      await executeActions([{ type: 'PATCH_FILE', targetPath: 'source.txt', patch }], spec, async () => true);
      expect(await readFile(join(dir, 'source.txt'), 'utf8')).toBe(before.replace('before', 'patched'));
    });
  });
  it('accepts a patch whose text only looks like a mode header', async () => {
    const { dir, spec } = await setup(); await writeFile(join(dir, 'source.txt'), 'threshold mode\nbefore\n');
    const patch = 'diff --git a/source.txt b/source.txt\n--- a/source.txt\n+++ b/source.txt\n@@ -1,2 +1,2 @@\n threshold mode\n-before\n+patched\n';
    await executeActions([{ type: 'PATCH_FILE', targetPath: 'source.txt', patch }], spec, async () => true);
    expect(await readFile(join(dir, 'source.txt'), 'utf8')).toBe('threshold mode\npatched\n');
  });
});

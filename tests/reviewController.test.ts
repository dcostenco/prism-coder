import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'review-home-'));
  const root = join(home, '.prism-mcp', 'review-control');
  const run = (...args: string[]) => spawnSync(process.execPath, ['dist/cli.js', 'review', ...args], {
    env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8', timeout: 15000,
  });
  return { home, root, run };
}

describe('supervised review delivery', () => {
  it('distinguishes ordinary chats from supervised proposals without creating state', () => {
    const { root, run } = fixture();
    const r = run('status');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Ordinary chats are not supervised');
    expect(r.stdout).toMatch(/not installed|macOS required/i);
    expect(existsSync(root)).toBe(false);
  });
  it('refuses an unrecognized bundle and preserves prior journal and custom settings', () => {
    const { root, home, run } = fixture();
    const state = join(root, 'state');
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const marker = join(state, 'enrollment.json');
    writeFileSync(marker, 'existing');
    const custom = join(home, '.codex', 'hooks.json');
    mkdirSync(join(home, '.codex'));
    writeFileSync(custom, '{"custom":true}');
    const file = join(home, 'unrecognized.json');
    writeFileSync(file, '{}');
    const r = run('install', file);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/bundle|macOS required/i);
    expect(readFileSync(marker, 'utf8')).toBe('existing');
    expect(readFileSync(custom, 'utf8')).toBe('{"custom":true}');
  });
  it('never substitutes ordinary execution when the controller is unavailable', () => {
    const { root, run } = fixture();
    for (const host of ['claude', 'codex']) {
      const r = run('propose', 'a'.repeat(32), host);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/not installed|macOS required/i);
    }
    expect(existsSync(root)).toBe(false);
  });
});

describe.runIf(process.platform === 'darwin')('private review delivery on macOS', () => {
  function channel(visibility: string) {
    const { home, root } = fixture();
    const calls = join(home, 'calls');
    writeFileSync(join(home, 'gh'), [
      '#!/bin/sh',
      'echo "$*" >> "$HOME/calls"',
      'if test "$1" = repo; then echo "$VISIBILITY"; else echo "unverified"; fi',
    ].join('\n'), { mode: 0o700 });
    const cli = (...args: string[]) => spawnSync(process.execPath, ['dist/cli.js', ...args], {
      env: { HOME: home, PATH: home + ':' + process.env.PATH, VISIBILITY: visibility },
      encoding: 'utf8', timeout: 15000,
    });
    return { root, calls, cli };
  }

  it('never downloads from a public or internal repository', () => {
    for (const visibility of ['PUBLIC', 'INTERNAL']) {
      const { cli, calls, root } = channel(visibility);
      const r = cli('review', 'fetch', 'team/tools');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('private repository');
      expect(readFileSync(calls, 'utf8')).not.toContain('release download');
      expect(existsSync(root)).toBe(false);
    }
  });

  it('requires exact pinned bytes before installation, even for private repositories', () => {
    const { cli, calls, root } = channel('PRIVATE');
    expect(cli('review', 'fetch', 'another/operator-kit').stderr).toContain('does not match');
    expect(readFileSync(calls, 'utf8')).toMatch(/release download prism-review-[a-f0-9]{64} .*github.com\/another\/operator-kit/);
    expect(existsSync(root)).toBe(false);
  });

  it('keeps connect previews offline and rejects malformed repository names', () => {
    const { cli, calls, root } = channel('PRIVATE');
    const r = cli('connect', '--host', 'codex', '--no-self-update', '--no-models',
      '--review-from', 'team/tools', '--dry-run');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Would verify');
    expect(cli('review', 'fetch', 'https://example.invalid/x/y').status).toBe(1);
    expect(existsSync(calls)).toBe(false);
    expect(existsSync(root)).toBe(false);
  });
});

it('offers only Mac review commands and leaves enrollment to the operator', () => {
  const { root, run } = fixture();
  const help = run('--help');
  expect(help.status).toBe(0);
  for (const name of ['pair-phone', 'revoke-phone', 'phone-enroll', 'phone-stop', 'phone-resume']) {
    expect(help.stdout).not.toContain(name);
  }
  for (const name of ['status', 'install', 'fetch', 'check-commit', 'init', 'show', 'enroll', 'expand', 'propose']) {
    expect(help.stdout).toContain(name);
  }
  expect(run('phone-stop', 'example', 'request.txt').status).toBe(1);
  expect(existsSync(root)).toBe(false);
});

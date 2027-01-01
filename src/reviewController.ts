/** Optional, separately distributed macOS companion. No lifecycle or MCP execution. */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';

// Digest of the complete, canonical UTF-8 companion. Update only with a reviewed release.
const PIN = 'daa8acc1c31a4637c54f28c4d7d160043ef9748bd4d515fe8b225c372f07d28c';
const base = join(homedir(), '.prism-mcp');
const root = join(base, 'review-control');
const runtime = join(root, PIN);
const state = join(root, 'state');
const boundary = 'Ordinary chats are not supervised. Only explicitly approved proposals use the controller.';
const missing = 'Review companion not installed. Use prism review install <private-bundle>.';

function check(ok: unknown, reason = 'Review installation could not be verified.'): asserts ok {
  if (!ok) throw new Error(reason);
}

function privateDir(path: string, create = false): boolean {
  if (create && !lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return false;
  check(st.isDirectory() && st.uid === process.getuid?.() && !(st.mode & 0o022)
    && realpathSync(path) === path && (path === base || !(st.mode & 0o077)));
  return true;
}

function verifyBytes(bytes: Buffer) {
  check(createHash('sha256').update(bytes).digest('hex') === PIN, 'Review bundle does not match this Prism release.');
}

function verifyTree(dir: string) {
  const files = new Map<string, string>();
  function visit(folder: string) {
    check(privateDir(folder));
    for (const entry of readdirSync(folder)) {
      const file = join(folder, entry);
      const st = lstatSync(file);
      if (st.isDirectory()) visit(file);
      else {
        check(st.isFile() && st.uid === process.getuid?.() && !(st.mode & 0o077) && st.nlink === 1);
        files.set(relative(dir, file), readFileSync(file, 'utf8'));
      }
    }
  }
  visit(dir);
  const paths = [...files.keys()].sort();
  verifyBytes(Buffer.from(JSON.stringify(Object.fromEntries(paths.map(p => [p, files.get(p)])))));
}

function available(): boolean {
  if (!privateDir(base) || !privateDir(root) || !privateDir(runtime)) return false;
  verifyTree(runtime);
  return true;
}

function install(file: string) {
  check(lstatSync(file).isFile(), 'Expected a private review bundle file.');
  installBytes(readFileSync(file));
}

// Only explicit operator actions use GitHub. Authentication stays with gh.
export function fetchReview(repository: string, preview = false) {
  check(process.platform === 'darwin', 'macOS required for supervised proposals.');
  check(/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(repository),
    'Use a GitHub owner/repository name.');
  if (preview) return console.log('Would verify and install the matching private review companion. No download in preview.');
  if (available()) return console.log('Matching review companion already verified.');
  const source = 'github.com/' + repository;
  const gh = (args: string[]) => {
    const result = spawnSync('gh', args, {
      cwd: homedir(), timeout: 30000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
    });
    check(!result.error && result.status === 0,
      'Private review download unavailable. Check GitHub CLI sign-in, repository access and the matching release.');
    return result.stdout;
  };
  check(gh(['repo', 'view', source, '--json', 'visibility', '--jq', '.visibility']).toString().trim() === 'PRIVATE',
    'A private repository is required for review delivery.');
  installBytes(gh(['release', 'download', 'prism-review-' + PIN, '--repo', source,
    '--pattern', 'controller.json', '--output', '-']));
  console.log('Private review companion verified. Run prism review status. ' + boundary);
}

function installBytes(bytes: Buffer) {
  verifyBytes(bytes);
  if (available()) return;
  privateDir(base, true);
  privateDir(root, true);
  const stage = mkdtempSync(join(root, '.install-'));
  const contents: Record<string, string> = JSON.parse(bytes.toString('utf8'));
  for (const [path, text] of Object.entries(contents)) {
    check(path.split('/').every(s => /^[a-zA-Z0-9_-][.a-zA-Z0-9_-]*$/.test(s)));
    const target = join(stage, path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, text, { flag: 'wx', mode: 0o600 });
  }
  verifyTree(stage);
  renameSync(stage, runtime);
}

function run(op: string, args: string[]) {
  try {
    if (op === 'status') console.log(boundary);
    if (process.platform !== 'darwin') {
      if (op === 'status') return console.log('macOS required for supervised proposals.');
      throw new Error('macOS required for supervised proposals.');
    }
    if (op === 'fetch') return fetchReview(args[0]);
    if (op === 'install') {
      install(resolve(args[0]));
      return console.log('Review companion verified. Run prism review status. ' + boundary);
    }
    if (!available()) {
      if (op === 'status') return console.log(missing);
      throw new Error(missing);
    }
    if (op !== 'init' && !privateDir(state)) {
      const message = 'Companion verified. No journal at the expected location. Check for prior history before first-time prism review init.';
      if (op === 'status') return console.log(message);
      throw new Error(message);
    }
    if (['status', 'enroll', 'expand', 'propose'].includes(op) && !lstatSync(join(state, 'managed.json'), { throwIfNoEntry: false })) {
      const message = 'Enrollment requires an operator-provided managed.json in the journal directory with checks and an independent reviewer.';
      if (op === 'status') console.log(message);
      else throw new Error(message);
    }
    if (op === 'propose') {
      check(['claude', 'codex'].includes(args[1]), 'Choose codex or claude.');
      args.push('--server', fileURLToPath(new URL('./server.js', import.meta.url)));
    }
    const entry = op === 'enroll' || op === 'expand' || op === 'propose' ? 'launcher.py' : 'owner.py';
    const script = join(runtime, 'scripts', 'review_control', entry);
    const result = spawnSync('python3', ['-I', '-B', script, state, op, ...args], {
      cwd: runtime, stdio: 'inherit',
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Review operation held.');
    process.exitCode = 1;
  }
}

export function registerReview(program: Command) {
  const review = program.command('review').description('Supervised local proposals on macOS. ' + boundary);
  review.command('status').description('Verify the companion and check the journal').action(() => run('status', []));
  review.command('install <bundle>').description('Install the matching private bundle').action(file => run('install', [file]));
  review.command('fetch <owner/repo>').description('Fetch the matching private companion through the GitHub CLI')
    .action(repo => run('fetch', [repo]));
  review.command('check-commit <project>').description('Check staged changes against the enrolled project and current approval')
    .action(repo => run('check-commit', [repo, process.cwd()]));
  review.command('init').description('Initialize the first journal with personal confirmation').action(() => run('init', []));
  review.command('show <task>').description('Show a supervised task and holds').action(task => run('show', [task]));
  review.command('enroll <checkout> <spec>').description('Confirm a clean checkout and approved scope')
    .action((source, spec) => run('enroll', [resolve(source), resolve(spec)]));
  review.command('expand <task> <checkout> <scope>').description('Confirm follow-up scope on the committed, approved tree')
    .action((task, source, scope) => run('expand', [task, resolve(source), resolve(scope)]));
  review.command('propose <task> <host>').description('Confirm one proposal in fresh codex or claude')
    .action((task, host) => run('propose', [task, host]));
}

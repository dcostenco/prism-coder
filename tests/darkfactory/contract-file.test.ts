import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PipelineState } from '../../src/storage/interface.js';

// The real runner, storage and test command; only the model is a stand-in.
const fake = vi.hoisted(() => ({ backend: null as any }));
vi.mock('../../src/storage/index.js', () => ({ getStorage: async () => fake.backend }));
vi.mock('../../src/utils/llm/factory.js', async original => ({
  ...await original<object>(),
  getLLMProvider: () => ({ generateText: async (_prompt: string, system: string) => REPLIES[/^Current Step: (\w+)$/m.exec(system)![1]] }),
}));
vi.mock('../../src/utils/inferencePolicy.js', async original => ({
  ...await original<object>(), requireMandatoryPolicies: async () => {},
}));

const CONTRACT = JSON.stringify({ criteria: [{ id: 'tests', description: 'The test command passes' }] });
const REPLIES: Record<string, string> = {
  PLAN_CONTRACT: CONTRACT, EXECUTE: JSON.stringify({ actions: [] }),
  EVALUATE: JSON.stringify({ pass: true, plan_viable: true, findings: [] }), VERIFY: 'checked',
};
const TERMINAL = ['COMPLETED', 'FAILED', 'ABORTED'];

let runner: typeof import('../../src/darkfactory/runner.js');
let config: typeof import('../../src/storage/configStorage.js');
let storage: any;
let root: string;
let folder: string;
const originalConfig = process.env.PRISM_CONFIG_PATH;
const originalPoll = process.env.PRISM_DARK_FACTORY_POLL_MS;

beforeEach(async () => {
  vi.resetModules();
  root = mkdtempSync(join(tmpdir(), 'factory-contract-'));
  folder = join(root, 'job');
  mkdirSync(folder);
  process.env.PRISM_CONFIG_PATH = join(root, 'config.db');
  process.env.PRISM_DARK_FACTORY_POLL_MS = '20';
  config = await import('../../src/storage/configStorage.js'); await config.initConfigStorage();
  const { SqliteStorage } = await import('../../src/storage/sqlite.js');
  storage = new SqliteStorage();
  await storage.initialize(true, join(root, 'data.db'));
  fake.backend = storage;
  runner = await import('../../src/darkfactory/runner.js');
});

afterEach(async () => {
  runner.stopDarkFactoryRunner();
  await new Promise(resolve => setTimeout(resolve, 100));
  await storage.close(); config.closeConfigStorage();
  if (originalConfig === undefined) delete process.env.PRISM_CONFIG_PATH; else process.env.PRISM_CONFIG_PATH = originalConfig;
  if (originalPoll === undefined) delete process.env.PRISM_DARK_FACTORY_POLL_MS; else process.env.PRISM_DARK_FACTORY_POLL_MS = originalPoll;
  rmSync(root, { recursive: true, force: true });
});

/** Runs a job from PLAN_CONTRACT to its end state. */
async function runJob(): Promise<PipelineState> {
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node run.cjs' } }));
  writeFileSync(join(folder, '.npmrc'), 'update-notifier=false\naudit=false\nfund=false\n');
  writeFileSync(join(folder, 'run.cjs'), '');
  const now = new Date().toISOString();
  const state: PipelineState = {
    id: randomUUID(), project: 'contract-file-test', user_id: 'default', status: 'PENDING', current_step: 'PLAN_CONTRACT', iteration: 0,
    spec: JSON.stringify({ objective: 'Make the test command pass', workingDirectory: folder, maxIterations: 1, testCommand: 'npm test' }),
    started_at: now, updated_at: now, last_heartbeat: now, error: null,
  };
  await storage.savePipeline(state);
  await runner.startDarkFactoryRunner();
  const read = (): Promise<PipelineState> => storage.getPipeline(state.id, 'default');
  await vi.waitFor(async () => expect(TERMINAL).toContain((await read()).status), { timeout: 45_000, interval: 25 });
  return read();
}

const contractFile = () => join(folder, 'contract_rubric.json');

describe('Factory keeps its contract file inside the job folder', () => {
  const inPlace = () => {
    expect(lstatSync(contractFile()).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(contractFile(), 'utf8'))).toEqual(JSON.parse(CONTRACT));
    expect(readdirSync(folder).filter(name => name.includes('contract_rubric'))).toEqual(['contract_rubric.json']);
  };
  it.each([
    // Symbolic links need extra rights on Windows.
    ...(process.platform === 'win32' ? [] : [
      { link: 'a symbolic link to an existing file', make: symlinkSync, content: 'kept\n' },
      { link: 'a symbolic link to a missing file', make: symlinkSync, content: undefined },
    ]),
    { link: 'a hard link', make: linkSync, content: 'kept\n' },
  ])('replaces $link with its own file and leaves the file outside as it was', async ({ make, content }) => {
    const outside = join(root, 'outside.json');
    if (content !== undefined) writeFileSync(outside, content);
    make(outside, contractFile());
    expect(await runJob()).toMatchObject({ status: 'COMPLETED' });
    expect(existsSync(outside) ? readFileSync(outside, 'utf8') : undefined).toBe(content);
    inPlace();
  }, 60_000);

  it('fails the job, names the file and leaves nothing behind when the name is a folder', async () => {
    mkdirSync(contractFile());
    const done = await runJob();
    expect(done.status).toBe('FAILED');
    expect(done.error).toContain('contract_rubric.json');
    expect(readdirSync(folder).filter(name => name.includes('contract_rubric'))).toEqual(['contract_rubric.json']);
  }, 60_000);

  // On macOS the temporary folder is itself reached through a link, so these also cover a linked parent folder.
  it.each([
    { where: 'a new file', before: undefined },
    { where: 'a longer normal file', before: 'old content\n'.repeat(100) },
  ])('writes the contract to $where', async ({ before }) => {
    if (before !== undefined) writeFileSync(contractFile(), before);
    expect(await runJob()).toMatchObject({ status: 'COMPLETED' });
    inPlace();
  }, 60_000);
});

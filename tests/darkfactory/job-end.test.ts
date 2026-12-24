import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createClient } from '@libsql/client';
import { JSDOM, VirtualConsole } from 'jsdom';
import { renderDashboardHTML } from '../../src/dashboard/ui.js';
import type { PipelineState } from '../../src/storage/interface.js';
import type { PipelineSpec } from '../../src/darkfactory/schema.js';

// The real runner, storage, test command, stop tool and dashboard server; only the model is a stand-in. The
// server of the jobs is a wrapper around the real storage that can lie, lose a save or not be reachable.
const fake = vi.hoisted(() => ({ backend: null as any, model: null as any, away: false, calls: 0 }));
vi.mock('../../src/storage/index.js', async original => ({
  ...await original<object>(),
  getStorage: async () => {
    fake.calls++;
    if (fake.away) throw new Error('storage not ready');
    return fake.backend;
  },
}));
vi.mock('../../src/utils/llm/factory.js', async original => ({
  ...await original<object>(),
  getLLMProvider: () => ({ generateText: async (prompt: string, system: string) => fake.model(prompt, system) }),
}));
vi.mock('../../src/utils/inferencePolicy.js', async original => ({
  ...await original<object>(), requireMandatoryPolicies: async () => {},
}));

const CONTRACT = JSON.stringify({ criteria: [{ id: 'tests', description: 'The test command passes' }] });
const PASS = JSON.stringify({ pass: true, plan_viable: true, findings: [] });
const WRITE = JSON.stringify({ actions: [{ type: 'WRITE_FILE', targetPath: 'out.txt', content: 'written' }] });
const TERMINAL = ['COMPLETED', 'FAILED', 'ABORTED'];
// The steps that call the model in a job that passes at the first attempt. FINALIZE calls none.
const ONCE = ['INIT', 'PLAN', 'PLAN_CONTRACT', 'EXECUTE', 'EVALUATE', 'VERIFY'];
// Its first run says when it runs, and writes a second file only if it is still alive three seconds later.
const SLOW_COMMAND = `const fs = require('node:fs'); if (!fs.existsSync('ready')) { fs.writeFileSync('ready', 'yes'); setTimeout(() => fs.writeFileSync('late', 'bad'), 3000); }`;

type Row = PipelineState;
type Surface = 'tool' | 'dashboard';
const SURFACES: Surface[] = ['tool', 'dashboard'];

let runner: typeof import('../../src/darkfactory/runner.js');
let config: typeof import('../../src/storage/configStorage.js');
let authority: typeof import('../../src/darkfactory/executionAuthority.js');
let storage: any;
let folder: string;
let prompts: Array<{ job: string; step: string }>;
let replies: Record<string, () => string | Promise<string>>;
let onRead: (row: Row | null, id: string) => Row | null;
let onSave: (state: Row) => void | Promise<void>;
let offline: boolean;
let keepsRunning: boolean;
let events: string[];
let servers: http.Server[];
let port: number;

beforeEach(async () => {
  vi.resetModules();
  folder = mkdtempSync(join(tmpdir(), 'factory-end-'));
  // The dashboard writes its port and link below the home folder.
  vi.stubEnv('HOME', folder);
  vi.stubEnv('USERPROFILE', folder);
  vi.stubEnv('PRISM_CONFIG_PATH', join(folder, 'config.db'));
  vi.stubEnv('PRISM_DARK_FACTORY_POLL_MS', '20');
  prompts = []; events = []; servers = []; offline = false; keepsRunning = false; fake.away = false; fake.calls = 0;
  onRead = row => row; onSave = () => {};
  replies = {
    INIT: () => 'ready', PLAN: () => 'plan', PLAN_CONTRACT: () => CONTRACT, EXECUTE: () => '{"actions":[]}',
    EVALUATE: () => PASS, VERIFY: () => 'checked',
  };
  fake.model = (_prompt: string, system: string) => {
    const step = /^Current Step: (\w+)$/m.exec(system)![1];
    prompts.push({ job: /── Objective ──\n(.*)\n/.exec(system)![1], step });
    return replies[step]();
  };
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node run.cjs' } }));
  writeFileSync(join(folder, '.npmrc'), 'update-notifier=false\naudit=false\nfund=false\n');
  testCommandExits(0);
  config = await import('../../src/storage/configStorage.js'); await config.initConfigStorage();
  const { SqliteStorage } = await import('../../src/storage/sqlite.js');
  storage = new SqliteStorage();
  await storage.initialize(true, join(folder, 'data.db'));
  const reach = () => { if (offline) throw new Error('server unreachable'); };
  fake.backend = {
    listPipelines: async (...args: unknown[]) => { reach(); return storage.listPipelines(...args); },
    getPipeline: async (id: string, user: string) => { reach(); return onRead(await storage.getPipeline(id, user), id); },
    savePipeline: async (state: Row) => {
      reach();
      await onSave(state);
      // The server takes the stop and goes on showing the job as running.
      if (keepsRunning && state.status === 'ABORTED') return;
      await storage.savePipeline(state);
    },
    saveLedger: async (entry: any) => { reach(); events.push(entry.event_type); await storage.saveLedger(entry); },
  };
  authority = await import('../../src/darkfactory/executionAuthority.js');
  runner = await import('../../src/darkfactory/runner.js');
});

afterEach(async () => {
  runner.stopDarkFactoryRunner();
  await sleep(100);
  await Promise.all(servers.map(server => new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
  vi.restoreAllMocks();
  await storage.close(); config.closeConfigStorage();
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const testCommand = (script: string) => writeFileSync(join(folder, 'run.cjs'), script);
function testCommandExits(code: number) {
  testCommand(`require('node:fs').appendFileSync('runs', 'run\\n'); process.exitCode = ${code};`);
}
const commandRuns = () => existsSync(join(folder, 'runs')) ? readFileSync(join(folder, 'runs'), 'utf8').split('\n').filter(Boolean).length : 0;
const made = (name: string) => existsSync(join(folder, name));

function jobRow(spec: Partial<PipelineSpec> = {}, row: Partial<Row> = {}): Row {
  const now = new Date().toISOString();
  return {
    id: randomUUID(), project: 'job-end-test', user_id: 'default', status: 'PENDING', current_step: 'INIT', iteration: 0,
    spec: JSON.stringify({ objective: 'Make the test command pass', workingDirectory: folder, maxIterations: 1,
      testCommand: 'npm test', allowedWritePaths: ['out.txt'], ...spec }),
    started_at: now, updated_at: now, last_heartbeat: now, error: null, ...row,
  };
}
/** A job in the true store with its receipt, as a start on this computer leaves it. */
async function approve(spec: Partial<PipelineSpec> = {}, row: Partial<Row> = {}): Promise<Row> {
  const state = jobRow(spec, row);
  await storage.savePipeline(state);
  await authority.registerPipelineAuthority(state);
  return state;
}

const truth = (id: string): Promise<Row> => storage.getPipeline(id, 'default');
const recorded = async (id: string) => (await authority.readPipelineRecord?.(id))?.status;
const ended = async (id: string) => TERMINAL.includes((await truth(id)).status);
const steps = () => prompts.map(entry => entry.step);
const failures = () => events.filter(event => event === 'failure').length;
const until = (done: () => boolean | Promise<boolean>) =>
  vi.waitFor(async () => expect(await done()).toBe(true), { timeout: 45_000, interval: 20 });
/** Several more ticks of the runner, or more model steps than `limit`. */
async function fewTicks(limit: number) {
  const from = fake.calls;
  await until(() => fake.calls >= from + 10 || prompts.length > limit);
}
async function stopRunner() {
  runner.stopDarkFactoryRunner();
  await sleep(100);
}
/** Runs until the job has ended on the server, or more model steps ran than `limit`. */
async function run(id: string, limit: number) {
  await runner.startDarkFactoryRunner();
  await until(async () => prompts.length > limit || ended(id));
  await stopRunner();
}
/** A lease that its owner never releases, as a crash leaves it. */
async function leftoverLease(job: Row) {
  await until(async () => !!await config.claimFactoryLease(job, 1));
  await sleep(5);
}
async function onTheServer(sql: string, args: string[]) {
  const data = createClient({ url: `file:${join(folder, 'data.db')}` });
  await data.execute({ sql, args });
  data.close();
}
/** The true row is changed behind the back of the storage, which would refuse to open an ended job. */
async function putBack(id: string, status: 'PENDING' | 'RUNNING') {
  const now = new Date().toISOString();
  await onTheServer(`UPDATE dark_factory_pipelines SET status=?, current_step='EXECUTE', last_heartbeat=?, updated_at=? WHERE id=?`,
    [status, now, now, id]);
}
/** The settings database, with a change to the table of the job records if it is there. */
async function onTheRecords(sql: string, args: string[] = []) {
  const settings = createClient({ url: `file:${join(folder, 'config.db')}` });
  const table = await settings.execute(`SELECT 1 FROM sqlite_master WHERE name='dark_factory_progress'`);
  if (table.rows.length) await settings.execute({ sql, args });
  settings.close();
}
/** What an older version leaves: the receipt alone. The record is moved to a name that no job has. */
const withoutRecord = (id: string) => onTheRecords(`UPDATE dark_factory_progress SET pipeline_id='moved-'||pipeline_id WHERE pipeline_id=?`, [id]);

async function openDashboard() {
  const free = http.createServer();
  await new Promise<void>(resolve => free.listen(0, '127.0.0.1', resolve));
  const wanted = (free.address() as AddressInfo).port;
  await new Promise(resolve => free.close(resolve));
  vi.stubEnv('PRISM_DASHBOARD_PORT', String(wanted));
  vi.stubEnv('PRISM_DASHBOARD_NO_TOKEN', '1');
  for (const name of ['PRISM_DASHBOARD_USER', 'PRISM_DASHBOARD_PASS', 'PRISM_JWKS_URI', 'AUTH_JWKS_URI']) vi.stubEnv(name, '');
  const listen = http.Server.prototype.listen;
  const spy = vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server, ...args: any[]) {
    servers.push(this);
    return listen.apply(this, args as never);
  });
  const { startDashboardServer } = await import('../../src/dashboard/server.js');
  await startDashboardServer();
  spy.mockRestore();
  port = (servers.at(-1)!.address() as AddressInfo).port;
}
const open = async (where: Surface) => { if (where === 'dashboard') await openDashboard(); };

async function press(where: Surface, id: string): Promise<object> {
  if (where === 'dashboard') {
    const response = await fetch(`http://127.0.0.1:${port}/api/pipelines/${id}/abort`, { method: 'POST' });
    return { http: response.status, ...await response.json() as object };
  }
  const { sessionAbortPipelineHandler } = await import('../../src/tools/pipelineHandlers.js');
  const reply = await sessionAbortPipelineHandler({ pipeline_id: id });
  return { text: reply.content[0].text, isError: !!reply.isError };
}

const LATER = 'Pipeline stopped on this computer, the server will be told later.';
const REASON: Record<Surface, string> = {
  tool: 'Manually aborted by user via session_abort_pipeline.',
  dashboard: 'Manually aborted via dashboard kill switch.',
};
const answers = (where: Surface, id: string) => where === 'tool' ? {
  aborted: { text: `🛑 Pipeline \`${id}\` has been **ABORTED**.\n\nThe background runner will stop processing this pipeline on the next tick.`, isError: false },
  ended: (state: string) => ({ text: `ℹ️ Pipeline \`${id}\` is already in terminal state: **${state}**. No action needed.`, isError: false }),
  later: { text: `🛑 Pipeline \`${id}\` was stopped on this computer, the server will be told later.`, isError: false },
  missing: { text: `❌ Pipeline \`${id}\` not found.`, isError: true },
  notReady: { text: '❌ Failed to abort pipeline: storage not ready', isError: true },
} : {
  aborted: { http: 200, ok: true, status: 'ABORTED', message: 'Pipeline aborted. Runner will stop on next tick.' },
  ended: (state: string) => ({ http: 200, ok: true, status: state, message: `Pipeline already in terminal state: ${state}` }),
  later: { http: 200, ok: true, status: 'ABORTED', message: LATER },
  missing: { http: 404, error: 'Pipeline not found' },
  notReady: { http: 503, error: 'Storage initializing...' },
};

describe('Stop while the server keeps showing the job as running', () => {
  it.each(SURFACES)('pressed while the model writes a file change (%s): the file is not made', async where => {
    await open(where);
    keepsRunning = true;
    const job = await approve();
    let answer: object | undefined;
    replies.EXECUTE = async () => { answer = await press(where, job.id); return WRITE; };
    await runner.startDarkFactoryRunner();
    await until(() => !!answer);
    await fewTicks(4);
    expect({ answer, file: made('out.txt'), steps: steps(), record: await recorded(job.id) })
      .toEqual({ answer: answers(where, job.id).aborted, file: false, steps: ONCE.slice(0, 4), record: 'ABORTED' });
  }, 90_000);

  it.each(SURFACES)('pressed while the test command runs (%s): the command is ended', async where => {
    await open(where);
    testCommand(SLOW_COMMAND);
    keepsRunning = true;
    const job = await approve();
    await runner.startDarkFactoryRunner();
    await until(() => made('ready'));
    const started = Date.now();
    const answer = await press(where, job.id);
    await until(() => made('late') || Date.now() - started > 3_500);
    await fewTicks(ONCE.length);
    expect({ answer, late: made('late'), steps: steps(), record: await recorded(job.id) })
      .toEqual({ answer: answers(where, job.id).aborted, late: false, steps: ONCE, record: 'ABORTED' });
  }, 90_000);

  it('pressed while the model writes the contract: the contract file is not made', async () => {
    keepsRunning = true;
    const job = await approve();
    let answer: object | undefined;
    replies.PLAN_CONTRACT = async () => { answer = await press('tool', job.id); return CONTRACT; };
    await runner.startDarkFactoryRunner();
    await until(() => !!answer);
    await fewTicks(3);
    expect({ answer, contract: made('contract_rubric.json'), steps: steps(), record: await recorded(job.id) })
      .toEqual({ answer: answers('tool', job.id).aborted, contract: false, steps: ONCE.slice(0, 3), record: 'ABORTED' });
  }, 90_000);

  it('pressed while the result of a failed check is saved: no failure is written for the job', async () => {
    writeFileSync(join(folder, 'verification_harness.json'), JSON.stringify({ tests: [{ id: 'file', layer: 'data',
      description: 'The file exists', severity: 'abort', assertion: { type: 'file_exists', target: join(folder, 'missing.txt') } }] }));
    const job = await approve();
    let answer: object | undefined;
    fake.backend.saveVerificationHarness = (...args: unknown[]) => storage.saveVerificationHarness(...args);
    fake.backend.saveVerificationRun = async (...args: unknown[]) => {
      await storage.saveVerificationRun(...args);
      answer = await press('tool', job.id);
    };
    await runner.startDarkFactoryRunner();
    await until(() => !!answer);
    await fewTicks(ONCE.length);
    expect({ answer, failures: failures(), server: (await truth(job.id)).status })
      .toEqual({ answer: answers('tool', job.id).aborted, failures: 0, server: 'ABORTED' });
  }, 90_000);

  it('answered with the row of another job: only the job that was asked for is stopped', async () => {
    const [job, other] = [await approve(), await approve()];
    const others = await truth(other.id);
    onRead = (row, id) => id === job.id ? others : row;
    const answer = await press('tool', job.id);
    expect({ answer, job: await recorded(job.id), other: await recorded(other.id), server: (await truth(other.id)).status })
      .toEqual({ answer: answers('tool', job.id).later, job: 'ABORTED', other: 'PENDING', server: 'PENDING' });
  }, 90_000);
});

describe('The app is closed while the test command runs', () => {
  it('counts no failed test, and the step runs again after the next start', async () => {
    testCommand(SLOW_COMMAND);
    // The last attempt: a failed test would end the job.
    const job = await approve({}, { iteration: 1 });
    await runner.startDarkFactoryRunner();
    await until(() => made('ready'));
    runner.stopDarkFactoryRunner();
    let lease: Awaited<ReturnType<typeof config.claimFactoryLease>> = null;
    await until(async () => !!(lease = await config.claimFactoryLease(job)));
    await lease!.release();
    await run(job.id, ONCE.length + 1);
    expect({ server: (await truth(job.id)).status, failures: failures(), late: made('late'), steps: steps() })
      .toEqual({ server: 'COMPLETED', failures: 0, late: false, steps: [...ONCE, 'VERIFY'] });
  }, 90_000);
});

describe('Stop while the server cannot be reached', () => {
  it.each(SURFACES.flatMap(where => ['every call fails', 'the storage cannot be opened'].map(how => ({ where, how }))))(
    '$where, $how: stopped here at once, and the server is told when it is back', async ({ where, how }) => {
      await open(where);
      const job = await approve();
      let answer: object | undefined;
      replies.EXECUTE = async () => {
        if (how === 'every call fails') offline = true; else fake.away = true;
        answer = await press(where, job.id);
        return WRITE;
      };
      await runner.startDarkFactoryRunner();
      await until(() => !!answer);
      await fewTicks(4);
      offline = false; fake.away = false;
      await until(async () => prompts.length > 4 || ended(job.id));
      await fewTicks(4);
      expect({ answer, file: made('out.txt'), steps: steps(), server: (await truth(job.id)).status })
        .toEqual({ answer: answers(where, job.id).later, file: false, steps: ONCE.slice(0, 4), server: 'ABORTED' });
    }, 90_000);
});

describe('A job that has ended here stays ended', () => {
  it.each(SURFACES)('Stop on a job that has ended here and is still open on the server (%s)', async where => {
    await open(where);
    const job = await approve();
    let lost = false;
    onSave = state => {
      if (lost || state.status !== 'COMPLETED') return;
      lost = true;
      runner.stopDarkFactoryRunner();
      throw new Error('save lost');
    };
    await runner.startDarkFactoryRunner();
    await until(() => lost);
    await leftoverLease(job);
    // A server that refuses the end does not change the answer.
    onSave = () => { throw new Error('refused'); };
    const refused = { answer: await press(where, job.id), server: (await truth(job.id)).status };
    onSave = () => {};
    const told = { answer: await press(where, job.id), server: (await truth(job.id)).status };
    const answer = answers(where, job.id).ended('COMPLETED');
    expect({ refused, told }).toEqual({ refused: { answer, server: 'RUNNING' }, told: { answer, server: 'COMPLETED' } });
  }, 90_000);

  it.each(TERMINAL.flatMap(state => (['PENDING', 'RUNNING'] as const).map(back => ({ state, back }))))(
    'a $state job whose row is put back to $back does not run', async ({ state, back }) => {
      const first = await approve({ objective: 'First job', ...(state === 'FAILED' && { maxIterations: 0 }) });
      if (state === 'ABORTED') await press('tool', first.id);
      else {
        testCommandExits(state === 'FAILED' ? 1 : 0);
        await run(first.id, 40);
      }
      expect((await truth(first.id)).status).toBe(state);
      testCommandExits(0);
      prompts = [];
      await putBack(first.id, back);
      const second = await approve({ objective: 'Second job' });
      await runner.startDarkFactoryRunner();
      await until(async () => prompts.length > ONCE.length || ended(second.id));
      await fewTicks(ONCE.length);
      expect({ first: prompts.filter(entry => entry.job === 'First job').map(entry => entry.step), second: (await truth(second.id)).status })
        .toEqual({ first: [], second: 'COMPLETED' });
      // The local store takes no COMPLETED or FAILED for a PENDING row, so only these can show the end again.
      if (back === 'RUNNING' || state === 'ABORTED') expect((await truth(first.id)).status).toBe(state);
    }, 90_000);

  it.each([
    { name: 'its row is put back to PENDING', back: 'PENDING' as const, end: 'FAILED' },
    { name: 'the server says ABORTED once, then RUNNING', back: 'RUNNING' as const, end: 'ABORTED' },
  ])('after a crash the unfinished step is not repeated when $name', async ({ back, end }) => {
    // The local store takes no FAILED for a PENDING row, so there the end shows in the record.
    // The job appears after the start, so that the recovery of the start does not read it first.
    await runner.startDarkFactoryRunner();
    const job = jobRow({}, { status: 'RUNNING', current_step: 'EXECUTE' });
    await authority.registerPipelineAuthority(job);
    await leftoverLease(job);
    let told = false;
    if (end === 'ABORTED') onRead = row => {
      if (told || !row) return row;
      told = true;
      return { ...row, status: 'ABORTED' };
    };
    await storage.savePipeline({ ...job, status: back });
    await until(async () => prompts.length > 0 || await ended(job.id) || TERMINAL.includes((await recorded(job.id))!));
    await fewTicks(0);
    expect({ steps: steps(), record: await recorded(job.id) }).toEqual({ steps: [], record: end });
    if (back === 'RUNNING') expect((await truth(job.id)).status).toBe(end);
  }, 90_000);

  it.each(['the app is restarted', 'the heartbeat lapses'])(
    'a job whose last save was lost is COMPLETED, not FAILED, when %s', async how => {
      const job = await approve();
      let lost = false;
      onSave = async state => {
        if (lost || state.status !== 'COMPLETED') return;
        lost = true;
        if (how === 'the app is restarted') runner.stopDarkFactoryRunner();
        else await onTheServer('UPDATE dark_factory_pipelines SET last_heartbeat=? WHERE id=?',
          [new Date(Date.now() - 600_000).toISOString(), job.id]);
        throw new Error('save lost');
      };
      await runner.startDarkFactoryRunner();
      await until(() => lost);
      if (how === 'the app is restarted') {
        await leftoverLease(job);
        await runner.startDarkFactoryRunner();
      }
      await until(async () => prompts.length > ONCE.length || ended(job.id));
      await fewTicks(ONCE.length);
      expect({ server: (await truth(job.id)).status, failures: failures(), steps: steps() })
        .toEqual({ server: 'COMPLETED', failures: 0, steps: ONCE });
    }, 90_000);

  it('a stop seen once while the test command runs ends the job', async () => {
    testCommand(SLOW_COMMAND);
    let told = 0;
    onRead = row => {
      if (told || !row || !made('ready')) return row;
      told = Date.now();
      return { ...row, status: 'ABORTED' };
    };
    const job = await approve();
    await runner.startDarkFactoryRunner();
    await until(() => !!told);
    await until(() => made('late') || Date.now() - told > 3_500);
    await fewTicks(ONCE.length);
    expect({ late: made('late'), steps: steps(), record: await recorded(job.id), server: (await truth(job.id)).status })
      .toEqual({ late: false, steps: ONCE, record: 'ABORTED', server: 'ABORTED' });
  }, 90_000);
});

describe('The recovery of the start and the sweep end the record too', () => {
  /** After the job has failed, its row goes back to RUNNING. */
  async function expectStaysFailed(job: Row) {
    await until(async () => prompts.length > 0 || ended(job.id));
    const end = { server: (await truth(job.id)).status, record: await recorded(job.id) };
    await putBack(job.id, 'RUNNING');
    await fewTicks(0);
    expect({ end, steps: steps(), server: (await truth(job.id)).status })
      .toEqual({ end: { server: 'FAILED', record: 'FAILED' }, steps: [], server: 'FAILED' });
  }
  const lapsed = () => ({ status: 'RUNNING' as const, current_step: 'EXECUTE', last_heartbeat: new Date(Date.now() - 600_000).toISOString() });

  it('the recovery of the start', async () => {
    const job = await approve({}, { status: 'RUNNING', current_step: 'EXECUTE' });
    await leftoverLease(job);
    await runner.startDarkFactoryRunner();
    await expectStaysFailed(job);
  }, 90_000);

  it('the sweep', async () => {
    await runner.startDarkFactoryRunner();
    const job = await approve({}, lapsed());
    await expectStaysFailed(job);
    expect(failures()).toBe(1);
  }, 90_000);

  it.each(['a record', 'no record'])('the sweep writes one failure event for a job with %s when the server refuses its save once', async kind => {
    await runner.startDarkFactoryRunner();
    const job = jobRow({}, lapsed());
    await authority.registerPipelineAuthority(job);
    if (kind === 'no record') await withoutRecord(job.id);
    let refused = 0;
    onSave = state => { if (state.status === 'FAILED' && !refused++) throw new Error('refused'); };
    await storage.savePipeline(job);
    await until(async () => prompts.length > 0 || ended(job.id));
    await fewTicks(0);
    expect({ failures: failures(), server: (await truth(job.id)).status, steps: steps() })
      .toEqual({ failures: 1, server: 'FAILED', steps: [] });
  }, 90_000);

  it.each(['the recovery of the start', 'the sweep'])('%s ends no job when the server answers with the row of another one', async who => {
    if (who === 'the sweep') await runner.startDarkFactoryRunner();
    const state = who === 'the sweep' ? lapsed() : { status: 'RUNNING' as const, current_step: 'EXECUTE' };
    const [job, other] = [jobRow({}, state), jobRow({}, state)];
    for (const each of [job, other]) await authority.registerPipelineAuthority(each);
    await leftoverLease(job);
    // Another window is working on the other job.
    await config.claimFactoryLease(other);
    await storage.savePipeline(other);
    const others = await truth(other.id);
    let mixedUp = 0;
    onRead = (row, id) => { if (id !== job.id) return row; mixedUp++; return others; };
    await storage.savePipeline(job);
    if (who !== 'the sweep') await runner.startDarkFactoryRunner();
    await until(() => mixedUp > 0);
    await fewTicks(0);
    expect({ job: await recorded(job.id), other: await recorded(other.id), server: (await truth(other.id)).status, steps: steps() })
      .toEqual({ job: 'RUNNING', other: 'RUNNING', server: 'RUNNING', steps: [] });
  }, 90_000);
});

describe('The page sends the stop for the job it shows', () => {
  const pages: JSDOM[] = [];
  afterEach(async () => {
    await sleep(50);
    pages.splice(0).forEach(page => page.window.close());
  });

  async function openPage(answer: object) {
    const page = new JSDOM(renderDashboardHTML('test'), {
      runScripts: 'outside-only', url: 'http://127.0.0.1:34119/', virtualConsole: new VirtualConsole(),
    });
    pages.push(page);
    page.window.vis = { Network: class { on() {} } } as never;
    const defaults: Record<string, unknown> = {
      '/api/projects': { projects: ['prism-coder'] },
      '/api/graph': { nodes: [], edges: [] },
      '/api/account': { signed_in: false, configured: false, plan: 'free' },
    };
    const sent: string[] = [];
    page.window.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input), page.window.location.href);
      if (init?.method === 'POST') sent.push(url.pathname + url.search);
      return new Response(JSON.stringify(init?.method === 'POST' ? answer : defaults[url.pathname] ?? {}), { status: 200 });
    }) as typeof page.window.fetch;
    page.window.confirm = () => true;
    for (const script of page.window.document.querySelectorAll('script:not([src])')) page.window.eval(script.textContent || '');
    await vi.waitFor(() => expect(page.window.document.querySelector('#projectSelect option[value="prism-coder"]')).not.toBeNull());
    const shown = (id: string) => {
      const toast = page.window.document.getElementById(id)!;
      return toast.classList.contains('show') ? toast.textContent : null;
    };
    const window = page.window as unknown as Window & {
      abortPipeline(id: string): void; saveSetting(key: string, value: string): Promise<boolean>;
      showToast(text: string, isError?: boolean): void; showFixedToast(text: string, ok?: boolean): void;
    };
    return { window, sent, shown };
  }

  it.each([
    { name: 'the message of the answer', answer: { ok: true, status: 'ABORTED', message: LATER }, shown: LATER },
    { name: 'the fixed text without one', answer: { ok: true }, shown: 'Pipeline aborted' },
  ])('keeps a planted id inside its own address and shows $name', async ({ answer, shown }) => {
    const { window, sent, shown: visible } = await openPage(answer);
    const id = '../../settings?all=1';
    window.abortPipeline(id);
    await vi.waitFor(() => expect(visible('fixedToast')).not.toBeNull());
    expect({ sent, shown: visible('fixedToast') }).toEqual({ sent: [`/api/pipelines/${encodeURIComponent(id)}/abort`], shown });
  });

  it('guard: a saved setting says so', async () => {
    const { window, shown } = await openPage({ ok: true });
    await window.saveSetting('agent_name', 'Tester');
    expect(shown('fixedToast')).toBe('Saved ✓');
  });

  it('guard: a success after an error is not shown in the colour of the error', async () => {
    const { window } = await openPage({ ok: true });
    const { style } = window.document.getElementById('fixedToast')!;
    window.showFixedToast('Skill saved', true);
    const before = style.color;
    window.showToast('Export failed', true);
    const error = style.color;
    window.showFixedToast('Skill saved', true);
    expect({ changed: error !== before, after: style.color }).toEqual({ changed: true, after: before });
  });
});

// Guards: what must stay as it is.
describe('Guard: Stop as before', () => {
  it.each(SURFACES)('an honest server: the answers of today (%s)', async where => {
    await open(where);
    const running = await approve({}, { status: 'RUNNING' });
    const done = await approve({}, { status: 'RUNNING' });
    await storage.savePipeline({ ...await truth(done.id), status: 'COMPLETED' });
    const unknown = randomUUID();
    expect([await press(where, running.id), await press(where, running.id), await press(where, done.id), await press(where, unknown)])
      .toEqual([answers(where, running.id).aborted, answers(where, running.id).ended('ABORTED'),
        answers(where, done.id).ended('COMPLETED'), answers(where, unknown).missing]);
    expect(await truth(running.id)).toMatchObject({ status: 'ABORTED', error: REASON[where] });
    expect((await truth(done.id)).status).toBe('COMPLETED');
    fake.away = true;
    expect(await press(where, unknown)).toEqual(answers(where, unknown).notReady);
  }, 90_000);

  it.each(SURFACES)('a job without a record: as today, and its lease stays (%s)', async where => {
    await open(where);
    const job = await approve({}, { status: 'RUNNING' });
    await withoutRecord(job.id);
    const lease = (await config.claimFactoryLease(job))!;
    expect(await press(where, job.id)).toEqual(answers(where, job.id).aborted);
    expect({ held: await lease.isHeld(), server: (await truth(job.id)).status }).toEqual({ held: true, server: 'ABORTED' });
  }, 90_000);

  it.each(SURFACES)('records that cannot be written: the server still gets the stop (%s)', async where => {
    await open(where);
    const job = await approve({}, { status: 'RUNNING' });
    await onTheRecords('ALTER TABLE dark_factory_progress RENAME TO dark_factory_progress_away');
    expect(await press(where, job.id)).toEqual(answers(where, job.id).aborted);
    expect(await truth(job.id)).toMatchObject({ status: 'ABORTED', error: REASON[where] });
  }, 90_000);

  it('PENDING in the read after a failing test command: the command runs as often as with an honest server', async () => {
    testCommandExits(1);
    const first = await approve();
    await run(first.id, 40);
    const honest = { steps: steps(), runs: commandRuns(), end: (await truth(first.id)).status };
    prompts = [];
    rmSync(join(folder, 'runs'), { force: true });
    const second = await approve();
    let seen = 0;
    let lies = 0;
    onRead = row => {
      if (!row || commandRuns() === seen) return row;
      seen = commandRuns();
      lies++;
      return { ...row, status: 'PENDING' };
    };
    await run(second.id, honest.steps.length);
    expect({ steps: steps(), runs: commandRuns(), end: (await truth(second.id)).status }).toEqual(honest);
    expect(honest).toMatchObject({ runs: 2, end: 'FAILED' });
    // One for each of the two jobs, written just after its end.
    await until(() => failures() === 2);
    expect(lies).toBeGreaterThan(0);
  }, 90_000);
});

/**
 * Factory prompt routing executes the decision module's answers: a request the module admits, with concrete files inside the workspace, a
 * verification command and an enabled, ready Factory, gets the pipeline recommendation; the client's own checks (file paths, write paths,
 * disabled, context, command) still apply; a decision that is not available routes to the host. The module's answers are the test
 * stand-in's (tests/fixtures/decisionModule.synthetic.mjs); which real requests qualify is tested privately.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { routeFactoryPrompt, type FactoryPromptContext } from '../../src/darkfactory/promptRouting.js';
import { _setImportedDecisionModuleForTest } from '../../src/utils/decisionModule.js';
import { ensureSyntheticDecisions } from '../fixtures/syntheticDecisionModule.js';
import { unloadThinPolicy } from '../fixtures/thinPolicySynthetic.js';

const CONTEXT: FactoryPromptContext = { enabled: true, project: 'mechanics', working_directory: '/workspace', storage_backend: 'local', test_command: 'npm test' };
const ADMITTED = 'synthetic-pipeline: change one.ts';
afterEach(() => { ensureSyntheticDecisions(); });

describe('Factory routing mechanics', () => {
  it('an admitted request gets the pipeline, with the files, write paths and command bound into its arguments', () => {
    const route = routeFactoryPrompt(ADMITTED, CONTEXT);
    expect(route).toMatchObject({ target: 'factory', recommended_tool: 'session_start_pipeline',
      recommended_args: { project: 'mechanics', working_directory: '/workspace', context_files: ['one.ts'], allowed_write_paths: ['one.ts'], test_command: 'npm test' } });
  });
  it('a request the module does not admit stays with the host, with the module\'s reason', () => {
    expect(routeFactoryPrompt('change one.ts', CONTEXT)).toMatchObject({ target: 'host', reason: 'Synthetic: not a pipeline request.' });
  });
  it('the client still refuses a path outside the workspace and a write path that is not a named file', () => {
    expect(routeFactoryPrompt('synthetic-pipeline: change ../one.ts', CONTEXT).target).toBe('host');
    expect(routeFactoryPrompt(ADMITTED, { ...CONTEXT, allowed_write_paths: ['other.ts'] }).target).toBe('host');
  });
  it('more files than the module allows stay with the host', () => {
    expect(routeFactoryPrompt('synthetic-pipeline: a.ts b.ts c.ts d.ts', CONTEXT).target).toBe('host');
  });
  it('disabled, missing context or no command: the host, marked as a candidate', () => {
    expect(routeFactoryPrompt(ADMITTED, { ...CONTEXT, enabled: false })).toMatchObject({ target: 'host', candidate: true });
    expect(routeFactoryPrompt(ADMITTED, { ...CONTEXT, working_directory: 'relative' })).toMatchObject({ target: 'host', candidate: true });
  });
  it('with no decision module, the host (never an error)', () => {
    unloadThinPolicy('decision_module'); _setImportedDecisionModuleForTest(null);
    expect(routeFactoryPrompt(ADMITTED, CONTEXT)).toMatchObject({ target: 'host', recommended_tool: null });
  });
});

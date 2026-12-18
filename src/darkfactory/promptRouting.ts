import path from 'node:path';
import { hostTasksRequired } from '../utils/hostTasks.js';
import type { StartPipelineArgs } from '../tools/pipelineDefinitions.js';
import { decide, served } from "../utils/thinPolicy.js";
import { DecisionModuleUnavailable } from "../utils/decisionModule.js";
import { routingPolicyState } from '../utils/thinPolicy.js';
import { ROUTING_POLICY_ABSENT_RATIONALE } from '../utils/routingPolicy.js';

/** Which requests may start a pipeline is the decision module's; it reads the served routing values through these getters. */
const featureValue = (key: string): unknown => served<unknown>("routing-feature", key);
const safetyValue = (key: string): unknown => served<unknown>("routing-safety", key);
const CODE_FILES = /(?:^|[\s`"'(])([A-Za-z0-9_./-]+\.(?:cjs|mjs|js|ts|tsx|py|go|rs|swift|rb|java|kt|cs))\b/g;
const CODE_EXTENSION = /\.(?:cjs|mjs|js|ts|tsx|py|go|rs|swift|rb|java|kt|cs)$/;
const NODE_TEST_COMMAND = /\b(node\s+--test\s+[A-Za-z0-9_./-]+\.(?:cjs|mjs|js|ts))\b/;
const MESSAGES = {
  unavailable: 'Prism\'s routing decisions from Synalux are not available on this device right now; the host handles this request.',
  files: 'Factory needs concrete code files within the workspace, within its file limit.',
  writes: 'Factory write paths must be a nonempty subset of the validated concrete code files.',
  verify: 'Factory needs an explicit verification outcome.',
  command: 'The host must supply the repository verification command before starting Factory.',
  disabled: 'Factory is disabled for this MCP startup.',
  context: 'The host must supply the project and absolute working_directory before starting Factory.',
  paid: 'Factory execution through Synalux is unavailable until the Portal pipeline and verification APIs and their schema are ready.',
  candidate: 'Bounded implementation with concrete files and verification; the host should call the recommended pipeline tool automatically.',
  hostTasks: 'Host-authorized execution requires the host to review and execute task packets through the CLI; autonomous Factory execution is unavailable in this mode.',
} as const;

export interface FactoryPromptContext {
  enabled: boolean;
  project?: string;
  working_directory?: string;
  files_involved?: string[];
  test_command?: string;
  storage_backend?: string;
  factory_ready?: boolean;
  allowed_write_paths?: string[];
}

export interface FactoryPromptRoute {
  target: 'factory' | 'host';
  candidate: boolean;
  reason: string;
  recommended_tool: 'session_start_pipeline' | null;
  recommended_args?: StartPipelineArgs;
}

/** Routing is read-only. Pipeline creation remains a separate, side-effecting MCP call. */
export function routeFactoryPrompt(prompt: string, context: FactoryPromptContext): FactoryPromptRoute {
  const host = (reason: string, candidate = false): FactoryPromptRoute => ({ target: 'host', candidate, reason, recommended_tool: null });
  if (hostTasksRequired()) return host(MESSAGES.hostTasks);
  // Without both routing kinds verified: the host, before any routing value is read (the no-routing-policy table).
  const routing = routingPolicyState();
  if (!routing.safety || !routing.feature) return host(ROUTING_POLICY_ABSENT_RATIONALE);
  try { return routeDecided(prompt, context, host); } catch (e) {
    if (e instanceof DecisionModuleUnavailable) return host(MESSAGES.unavailable);   // fail closed: the host
    throw e;
  }
}

function routeDecided(prompt: string, context: FactoryPromptContext, host: (reason: string, candidate?: boolean) => FactoryPromptRoute): FactoryPromptRoute {
  const refused = decide<string | null>("factoryRequestGate", featureValue, safetyValue, prompt);
  if (refused !== null) return host(refused);
  const files = [...new Set(context.files_involved ?? [...prompt.matchAll(CODE_FILES)].map(match => match[1]))];
  if (files.length === 0 || files.length > decide<number>("factoryFileLimit") || files.some(file => !CODE_EXTENSION.test(file) || path.isAbsolute(file) || file.split(/[\\/]/).includes('..'))) return host(MESSAGES.files);
  const writePaths = [...new Set(context.allowed_write_paths ?? files)];
  if (!writePaths.length || writePaths.some(file => path.isAbsolute(file) || file.split(/[\\/]/).includes('..') || !files.includes(file))) return host(MESSAGES.writes);
  if (!context.test_command && !decide<boolean>("factoryVerifyStated", featureValue, prompt)) return host(MESSAGES.verify);
  if (!context.enabled) return host(MESSAGES.disabled, true);
  if (context.factory_ready === false || context.storage_backend === 'unavailable' || (context.storage_backend === 'synalux' && context.factory_ready !== true)) return host(MESSAGES.paid, true);
  if (!context.project?.trim() || !context.working_directory || !path.isAbsolute(context.working_directory)) return host(MESSAGES.context, true);
  const testCommand = context.test_command || NODE_TEST_COMMAND.exec(prompt)?.[1];
  if (!testCommand) return host(MESSAGES.command, true);
  const objective = `${prompt}\nVerification command: ${testCommand}`;
  return {
    target: 'factory', candidate: true, reason: MESSAGES.candidate,
    recommended_tool: 'session_start_pipeline',
    recommended_args: { project: context.project.trim(), objective, working_directory: context.working_directory, context_files: files, max_iterations: 3, test_command: testCommand, allowed_write_paths: writePaths },
  };
}

export function formatFactoryPromptRoute(route: FactoryPromptRoute): string {
  return `<prism_factory_route>${JSON.stringify(route)}</prism_factory_route>`;
}

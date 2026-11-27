import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail } from '../../i18n.ts';
import { liveMessagesEnabled } from '../config.ts';
import { agy } from './agy.ts';
import { generic } from './generic.ts';
import type { WorkerAdapter } from './types.ts';

export interface AgyAcpFlags {
  model?: string;
  addDirs: string[];
  /** Flags passed on to `agy acp` itself. */
  acpArgs: string[];
}

const RUNNER_PATH = fileURLToPath(new URL('./agy-acp-run.mjs', import.meta.url));
/** `agy acp` flags without a value that Alba passes on. */
const PASS_SWITCHES = new Set(['--sandbox', '--disable-telemetry', '--disable_telemetry', '--include-default-customizations']);
/** `agy acp` flags with a value that Alba passes on. */
const PASS_VALUES = new Set(['--agent']);
/** `agy -p` flags of an agy-cli template that mean nothing (or are always on) for an ACP session. */
const IGNORED_SWITCHES = new Set(['--dangerously-skip-permissions', '--disable-slash-commands']);
const IGNORED_VALUES = new Set(['--output-format', '--print-timeout', '-p', '--print', '--prompt', '--conversation']);

/**
 * Maps `launch.args` (agy-cli style) to an `agy acp` session: `--model` becomes `session/set_model`, `--add-dir` stays an
 * `agy acp` flag, prompt, output and conversation flags are handled by the driver. Refuses any other flag at config load.
 */
export function parseAgyAcpFlags(args: readonly string[], where = 'agy-acp'): AgyAcpFlags {
  const out: AgyAcpFlags = { addDirs: [], acpArgs: [] };
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    // Positional words (`acp`, `{session_args}`, prompt text) are the driver's business.
    if (!raw || !raw.startsWith('-')) continue;
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : undefined;
    const value = (): string => {
      if (inline !== undefined) {
        if (!inline) fail('{where}: flag "{flag}" requires a value.', { where, flag });
        return inline;
      }
      const v = args[i + 1];
      if (v === undefined) fail('{where}: flag "{flag}" requires a value.', { where, flag });
      i++;
      return v;
    };
    if (flag === '--model' || flag === '-m') { const v = value(); if (v && v !== '{model}') out.model = v; continue; }
    if (flag === '--add-dir') { out.addDirs.push(value()); continue; }
    if (PASS_VALUES.has(flag)) { out.acpArgs.push(flag, value()); continue; }
    if (PASS_SWITCHES.has(flag)) { out.acpArgs.push(raw); continue; }
    if (IGNORED_VALUES.has(flag)) { value(); continue; }
    if (IGNORED_SWITCHES.has(flag)) continue;
    fail('{where}: engine agy-acp cannot map flag "{flag}" to agy acp.', { where, flag });
  }
  return out;
}

/**
 * The Antigravity CLI as an Agent Client Protocol server (`agy acp`, JSON-RPC over stdio), driven by `agy-acp-run.mjs`.
 * The driver prints agy-cli's stream-json events, so usage, failure classification, the live view and the transcript are
 * the agy-cli ones. One live session: inbox messages reach a running turn as another `session/prompt`.
 */
export const agyAcp: WorkerAdapter = {
  ...generic,
  id: 'agy-acp',
  structured: true,
  nativeResume: true,
  usage: agy.usage,
  failure: agy.failure,
  prepare(args, c) {
    const parsed = parseAgyAcpFlags([...(c.extraArgs ?? []), ...args], `worker "${c.worker.id}"`);
    const model = c.worker.model ?? c.worker.launch?.model ?? parsed.model;
    const specFile = c.promptFile.endsWith('.prompt.md')
      ? c.promptFile.slice(0, -'.prompt.md'.length) + '.agy-acp.json'
      : path.join(c.stateDir, 'runs', `agy-acp-${randomUUID()}.json`);
    mkdirSync(path.dirname(specFile), { recursive: true });
    const slash = (p: string) => p.replace(/\\/g, '/');
    // The prompt file lives in the state folder, outside the worktree (the workspace agy opens): add its folder.
    const promptDir = slash(path.dirname(c.promptFile));
    const addDirs = [...new Set([...parsed.addDirs.map(slash), promptDir])];
    const spec = {
      agyProgram: c.program ?? c.worker.launch?.program ?? 'agy',
      acpArgs: parsed.acpArgs,
      addDirs,
      cwd: c.cwd ?? process.cwd(),
      promptFile: c.promptFile,
      lastFile: c.lastFile,
      ...(model ? { model } : {}),
      ...(c.resume ? { resume: c.resume } : {}),
      liveMessages: liveMessagesEnabled(c.worker) && !c.remote,
    };
    writeFileSync(specFile, JSON.stringify(spec, null, 2) + '\n', 'utf8');
    const driverArgs = [RUNNER_PATH, '--spec', specFile];
    args.splice(0, args.length, ...driverArgs);
    return { program: process.execPath, args: driverArgs, env: c.env, envUnset: c.envUnset };
  },
};

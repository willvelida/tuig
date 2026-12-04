import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CLI_NAME } from '../name.js';
import { budgets } from '../../runner/budgets.js';
import { envelope, type Envelope } from '../envelope.js';
import { cliError, codedError, ERRORS, type ErrorCode } from '../errors.js';
import {
  git,
  isTrusted,
  repositoryIdentity,
  trustFile,
  validateConfig,
} from '../../engine/repository-state.js';
import {
  createRecord,
  existingRecord,
  readRun,
  writeArtifact,
  writeSummary,
  type RunEvent,
} from '../../engine/record.js';
import { anthropicAdapter } from '../../runner/adapter/anthropic.js';
import { openAIAdapter, adapterError } from '../../runner/adapter/openai-compat.js';
import { replayAdapter } from '../../runner/adapter/replay.js';
import type { ModelConfig } from '../../runner/adapter/types.js';
import { control } from '../../runner/controller.js';
import type { Approver } from '../../runner/approval.js';
import { openTerminal, terminalApprover, type TerminalIO } from '../approval-prompt.js';
import type { Mode, PolicyRule } from '../../engine/policy.js';
import { detectSandbox, type Sandbox } from '../../sandbox/index.js';
import type { Budgets } from '../../runner/budgets.js';
import { loadChecks, type Check } from '../../checks/config.js';
import { executeCheck } from '../../checks/execute.js';
import {
  checkpoint,
  cleanupWorkspace,
  createWorkspace,
  diffPatch,
  diffStat,
  openWorkspace,
  restoreCheckpoint,
  type Workspace,
} from '../../engine/workspace.js';
import {
  answersMessage,
  g2Answers,
  g2NextAction,
  g2Problems,
  raisedQuestions,
  resumePoint,
  unrecordedQuestions,
  type HumanAnswer,
} from '../../runner/resume.js';
import { CONTRACT_DIR, CONTRACT_FILES, readContract } from '../../engine/contract.js';
import { contractExcerpt } from '../../runner/contract-excerpt.js';
import { runSkills } from '../../engine/skills.js';
import { knowledgePresent } from '../../engine/knowledge.js';
import { skillMetadata } from '../../runner/tools/skills.js';
import {
  approveTests,
  protectedTests,
  isProtectedTest,
  changedTests,
  protectionState,
  restoreProtectionState,
  ProtectionError,
} from '../../engine/protected-tests.js';
import { finalOracle, loadOracle, type Oracle, type TaskVerdict } from '../../engine/oracle.js';
import { secretGate, SECRET_GATE_FIX, type SecretGateResult } from '../../engine/secret-gate.js';
import {
  checkContract,
  finalContractCheck,
  type ContractCheckResult,
  type ContractFinding,
} from '../../engine/contract-check.js';
import { loadReceiptStore } from '../../engine/receipts.js';
import {
  workspaceIdentity,
  verifyWorkspace,
  type WorkspaceIdentity,
} from '../../engine/workspace-integrity.js';
import { loadSetup, executeSetup, type SetupResult } from '../../engine/setup.js';
import { selfHostConfig, verifySelfHost, type SelfHost } from '../../engine/self-host.js';
type Config = {
  mode: Mode;
  sandbox?: 'auto' | 'off';
  models: ModelConfig & { adapter?: string; replayFile?: string };
  budgets?: Partial<Budgets>;
  policy?: { allowedCommands?: string[][]; rules?: PolicyRule[]; passEnv?: string[] };
  tasksDir?: string;
  syntheticFixture?: boolean;
  protectedTests?: string[];
  protectedPaths?: string[];
  selfHost?: SelfHost;
  secretGate?: 'required' | 'off';
  /** Context files (ADR 0060): off withholds the contract excerpt, skills and knowledge tools. */
  context?: 'on' | 'off';
};
export function rootAt(cwd: string): string {
  return realpathSync(git(['rev-parse', '--show-toplevel'], cwd));
}
function trusted(root: string): Config {
  if (!isTrusted(repositoryIdentity(root), trustFile())) throw adapterError('TUIG_E_UNTRUSTED');
  const file = join(root, '.tuig/config.json');
  if (!existsSync(file)) throw adapterError('TUIG_E_UNCONFIGURED');
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (validateConfig(value).length) throw adapterError('TUIG_E_CONFIG');
  return value as Config;
}
export function commandFailure(command: string, error: unknown): Envelope {
  const code =
    error &&
    typeof error === 'object' &&
    'code' in error &&
    Object.hasOwn(ERRORS, String(error.code))
      ? (String(error.code) as ErrorCode)
      : 'TUIG_E_CONFIG';
  const diagnostic =
    error instanceof ProtectionError
      ? { code: error.code, message: error.message, fix: error.fix }
      : code === 'TUIG_E_RESUME' && error instanceof Error
        ? // Resume refusals say why and, for a G2 stop, exactly what the human does next.
          {
            code,
            message: error.message || ERRORS[code].message,
            fix:
              typeof (error as { fix?: unknown }).fix === 'string'
                ? String((error as { fix?: unknown }).fix)
                : ERRORS[code].fix,
          }
        : cliError(code);
  return envelope(
    command,
    {},
    {
      status: ['TUIG_E_UNTRUSTED', 'TUIG_E_UNCONFIGURED'].includes(code) ? 'unconfigured' : 'error',
      error: diagnostic,
      next_action: diagnostic.fix,
    },
  );
}
export async function runCommand(options: {
  taskId?: string;
  instruction?: string;
  cwd?: string;
  platform?: NodeJS.Platform;
  /** Decides approval requests. Defaults to the terminal prompt when one is available. */
  approver?: Approver;
  /** Force non-interactive behaviour (ask becomes deny) even on a terminal. */
  interactive?: boolean;
  /** Override sandbox detection (tests); null means no sandbox is available. */
  sandbox?: Sandbox | null;
  /** Continue a cancelled or interrupted run from its last checkpoint. */
  resume?: string;
  signal?: AbortSignal;
}): Promise<Envelope> {
  let terminal: TerminalIO | null = null;
  try {
    const root = rootAt(options.cwd ?? process.cwd()),
      config = trusted(root);
    const pin = selfHostConfig(config.selfHost);
    if (pin) verifySelfHost(root, pin, true);
    if (!['linux', 'darwin'].includes(options.platform ?? process.platform))
      throw adapterError('TUIG_E_PREREQUISITE');
    // auto-edit and auto run commands without asking, so they require a working OS sandbox.
    const autonomous = config.mode === 'auto-edit' || config.mode === 'auto';
    if (autonomous && config.sandbox === 'off') throw adapterError('TUIG_E_CONFIG');
    const sandbox =
      config.sandbox === 'off'
        ? null
        : options.sandbox === undefined
          ? detectSandbox(options.platform ?? process.platform)
          : options.sandbox;
    if (autonomous && !sandbox) throw adapterError('TUIG_E_SANDBOX');
    // Resuming continues the original task; the interrupted turn is rolled back and re-asked.
    const point = options.resume === undefined ? undefined : resumePoint(root, options.resume);
    let instruction = point ? point.task.instruction : options.instruction;
    let oracle: Oracle | undefined;
    const taskId = point ? point.task.taskId : (options.taskId ?? null);
    if (taskId) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(taskId)) throw adapterError('TUIG_E_USAGE');
      const taskDir = join(resolve(root, config.tasksDir ?? '.tuig/tasks'), taskId);
      const task = JSON.parse(readFileSync(join(taskDir, 'task.json'), 'utf8')) as Parameters<
        typeof loadOracle
      >[2] & {
        id: string;
        oracleReviewed: boolean;
      };
      if (task.id !== taskId || task.oracleReviewed !== true)
        throw adapterError('TUIG_E_ORACLE_REVIEW');
      oracle = loadOracle(root, taskDir, task);
      if (oracle && !sandbox) throw adapterError('TUIG_E_SANDBOX');
      if (!point) instruction = readFileSync(join(taskDir, 'instruction.md'), 'utf8');
    }
    if (!instruction?.trim()) throw adapterError('TUIG_E_USAGE');
    const checkConfig = { checks: loadChecks(root) };
    const setupCommands = loadSetup(root);
    const selfPatterns = [
      ...protectedTests(config.protectedPaths),
      ...protectedTests(config.protectedTests),
    ];
    const testPatterns = [...protectedTests(config.protectedTests), ...selfPatterns];
    if (!checkConfig.checks.length) throw adapterError('TUIG_E_CONFIG');
    if (
      config.policy?.allowedCommands &&
      (!Array.isArray(config.policy.allowedCommands) ||
        !config.policy.allowedCommands.every(
          (argv) =>
            Array.isArray(argv) &&
            argv.length > 0 &&
            argv.every((arg) => typeof arg === 'string' && arg.length > 0),
        ))
    )
      throw adapterError('TUIG_E_CONFIG');
    budgets(config.budgets ?? {});
    if (
      config.models.adapter &&
      !['replay', 'openai-compat', 'anthropic'].includes(config.models.adapter)
    )
      throw adapterError('TUIG_E_CONFIG');
    const adapter =
      config.models.adapter === 'replay'
        ? replayAdapter(
            readFileSync(resolve(root, config.models.replayFile ?? ''), 'utf8')
              .trim()
              .split(/\r?\n/)
              .map((line) => JSON.parse(line) as RunEvent),
          )
        : config.models.adapter === 'anthropic'
          ? anthropicAdapter(config.models)
          : openAIAdapter(config.models);
    if (
      adapter.endpoint !== 'replay' &&
      !['localhost', '127.0.0.1', '[::1]'].includes(new URL(adapter.endpoint).hostname) &&
      config.syntheticFixture !== true
    )
      throw adapterError('TUIG_E_POLICY_DENIED');
    // Each run works in its own worktree; the human's checkout is never touched.
    const id = randomUUID();
    let workspace: Workspace;
    const previousStart = point
      ? readRun(existingRecord(root, point.from)).events.find((e) => e.type === 'run_start')?.data
      : undefined;
    const savedProtection = point
      ? restoreProtectionState(previousStart?.protectionBaseline)
      : undefined;
    const savedIdentity = previousStart?.workspaceIdentity as WorkspaceIdentity | undefined;
    if (point && (!savedProtection?.ignored || !savedIdentity?.gitDir || !savedIdentity.commonDir))
      throw new ProtectionError(
        'TUIG_E_WORKSPACE',
        'Run-start integrity baseline is missing.',
        'Start a new run with a complete run-start baseline.',
      );
    let heard: HumanAnswer[] | undefined;
    if (point) {
      workspace = openWorkspace(
        root,
        point.workspace.id,
        point.workspace.base,
        savedIdentity!.gitDir,
      );
      verifyWorkspace(workspace, savedIdentity!);
      if (point.gate) {
        // G2 is cleared only by answers with receipts for the main repository (ADR 0053).
        const problems = g2Problems(root, workspace.path, point.from, point.gate.questions);
        if (problems.length)
          throw Object.assign(
            codedError(
              'TUIG_E_RESUME',
              'Run is awaiting a human at gate G2: ' + problems.join('; ') + '.',
            ),
            { fix: g2NextAction(point.from, point.gate.questions) },
          );
        heard = g2Answers(workspace.path, point.gate.questions);
      } else restoreCheckpoint(workspace, point.checkpoint.ref);
    } else workspace = createWorkspace(root, id);
    for (const check of checkConfig.checks)
      check.argv = check.argv.map((arg) =>
        arg === '{binary-under-test}'
          ? join(workspace.path, process.platform === 'win32' ? 'bin/tuig.exe' : 'bin/tuig')
          : arg,
      );
    const branch = workspace.branch;
    const passEnv = (config.policy?.passEnv ?? []).filter(
      (name) => name !== config.models.apiKeyEnv,
    );
    const store = createRecord(root, id, {
      sensitiveEnv: config.models.apiKeyEnv ? [config.models.apiKeyEnv] : [],
    });
    const identity = savedIdentity ?? workspaceIdentity(workspace);
    // Every harness Git call on the worktree is pinned to this directory (ADR 0063).
    workspace = { ...workspace, gitDir: identity.gitDir };
    const setupSandbox =
      setupCommands.length && !point
        ? (sandbox ?? detectSandbox(options.platform ?? process.platform))
        : sandbox;
    const setup: SetupResult = point
      ? ((previousStart?.setup as SetupResult | undefined) ?? { status: 'pass', commands: [] })
      : await executeSetup(workspace.path, setupCommands, store, {
          passEnv,
          ...(setupSandbox ? { sandbox: setupSandbox } : {}),
          ...(oracle ? { hiddenReadPaths: [oracle.sourceDirectory] } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
    if (setup.status !== 'pass') {
      const state = setup.status === 'cancelled' ? 'CANCELLED' : 'ERROR';
      const error = {
        code: 'TUIG_E_PREREQUISITE' as const,
        message:
          'Trusted setup ' +
          (setup.status === 'cancelled' ? 'was cancelled.' : 'failed or timed out.'),
        fix: 'Inspect the setup tool log, prepare offline dependencies/cache and review trusted setup commands, then start a new run.',
      };
      appendEvent(store, 'state_transition', { from: 'SETUP', to: state, reason: error.message });
      appendEvent(store, 'run_end', { state, reason: error.message });
      const data = { id, state, branch, base: workspace.base, worktree: workspace.path, setup };
      writeSummary(store, {
        ...data,
        error,
        ...(pin ? { selfHost: { ...pin, protectedPathsTouched: [] } } : {}),
      });
      return envelope('run', data, { status: 'error', error, next_action: error.fix });
    }
    verifyWorkspace(workspace, identity);
    const protectionBaseline = savedProtection ?? protectionState(workspace, testPatterns);
    if (point) {
      // Link both ways before running, so a crash of the resumed run is itself resumable.
      const previous = existingRecord(root, point.from);
      const summary = (readRun(previous).summary ?? {}) as Record<string, unknown>;
      writeSummary(previous, {
        ...summary,
        id: point.from,
        state: summary.state ?? point.previous,
        resumedAs: id,
      });
    }
    terminal = options.approver || options.interactive === false ? null : openTerminal();
    const approver =
      options.approver ??
      (terminal ? terminalApprover(terminal, () => diffStat(workspace)) : undefined);
    const agents = existsSync(join(root, 'AGENTS.md'))
      ? readFileSync(join(root, 'AGENTS.md'), 'utf8')
      : '';
    // The context switch (ADR 0060) is recorded only when configured. A resumed run keeps the
    // setting its stopped run recorded, and one that recorded none ran with the default (on):
    // the current configuration is never consulted, so one task attempt never mixes conditions.
    const recordedContext = previousStart?.context;
    const contextSetting: 'on' | 'off' | undefined = point
      ? recordedContext === 'on' || recordedContext === 'off'
        ? recordedContext
        : undefined
      : config.context;
    const contextOff = contextSetting === 'off';
    // A G2 resume carries the human's answers in a resume message in both conditions (ADR 0060),
    // read when g2Problems verified them and redacted like the record.
    const answers = heard?.map((a) => ({
      id: a.id,
      question: store.clean(a.question),
      answer: store.clean(a.answer),
    }));
    const excerpt = contractExcerpt(workspace.path);
    // Like AGENTS.md, skills come from the main repository and are decided once (ADR 0055).
    const skills = contextOff ? undefined : runSkills(root);
    // The knowledge tools search and write the run worktree, so its docs/knowledge/ decides
    // whether they are offered; decided once at (re)start (ADR 0056).
    const knowledge = !contextOff && knowledgePresent(workspace.path);
    let taskVerdict: TaskVerdict = { verdict: 'not_evaluated', source: 'hidden_oracle' };
    let protectionError: ReturnType<typeof cliError> | undefined;
    // Stays undefined when the gate is not applicable, so nothing is recorded (ADR 0049).
    let contractResult: ContractCheckResult | undefined;
    let secretResult: SecretGateResult = {
      enabled: config.secretGate === 'required',
      status: config.secretGate === 'required' ? 'not_evaluated' : 'disabled',
      findings: [],
    };
    const result = await control({
      ...(options.signal ? { signal: options.signal } : {}),
      root: workspace.path,
      store,
      start: {
        workspace: { id: workspace.id, branch, base: workspace.base },
        mode: config.mode,
        sandbox: sandbox?.kind ?? 'none',
        secretGate: config.secretGate ?? 'legacy-off',
        protectionBaseline,
        setup,
        workspaceIdentity: identity,
        ...(pin ? { selfHost: pin, protectedPaths: selfPatterns } : {}),
        task: { taskId, instruction },
        ...(contextSetting ? { context: contextSetting } : {}),
        ...(skills ? { skills: skills.map((skill) => skill.name) } : {}),
        ...(knowledge ? { knowledge: true } : {}),
        ...(point
          ? {
              resume: {
                from: point.from,
                previous: point.previous,
                turn: point.turn,
                checkpoint: point.checkpoint,
                discarded: point.discarded,
                totals: point.totals,
                repaired: point.repaired,
                ...(point.gate
                  ? {
                      gate: point.gate.gate,
                      questions: point.gate.questions,
                      skipped: point.gate.skipped,
                      ...(answers?.length ? { answers } : {}),
                    }
                  : {}),
              },
            }
          : {}),
      },
      ...(point
        ? {
            resume: {
              conversation: answers?.length
                ? [...point.conversation, answersMessage(answers)]
                : point.conversation,
              totals: point.totals,
              repaired: point.repaired,
            },
          }
        : {}),
      policy: {
        mode: config.mode,
        rules: config.policy?.rules ?? [],
        passEnv,
        ...(oracle ? { hiddenReadPaths: [oracle.sourceDirectory] } : {}),
        ...(sandbox ? { sandbox } : {}),
        // Agent Git is pinned to the Git directory recorded at run start (ADR 0063).
        gitDir: identity.gitDir,
      },
      ...(approver ? { approver } : {}),
      beforeTurn: (turn) => {
        try {
          appendEvent(store, 'checkpoint', { turn, ...checkpoint(workspace, turn) });
        } catch (error) {
          // A changed worktree `.git` stops the run before any Git runs on it (ADR 0063).
          if (error instanceof ProtectionError) {
            protectionError = { code: error.code, message: error.message, fix: error.fix };
            appendEvent(store, 'policy_denied', {
              tool: 'workspace_integrity',
              code: error.code,
              reason: error.message,
              next_action: error.fix,
            });
          }
          throw error;
        }
      },
      adapter,
      messages: [],
      ...(skills ? { skills: { root, metadata: skillMetadata(skills) } } : {}),
      ...(knowledge ? { knowledge: true } : {}),
      context: {
        agents,
        instruction,
        // Built from the worktree at (re)start, so a resumed run sees the human's answers.
        ...(excerpt === undefined ? {} : { contract: excerpt }),
        ...(excerpt !== undefined && contextOff ? { contractHidden: true } : {}),
      },
      limits: config.budgets ?? {},
      allowedCommands:
        config.policy?.allowedCommands ?? checkConfig.checks.map((check) => check.argv),
      checks: checkConfig.checks,
      protectedTests: testPatterns,
      finalize: async (eligible, signal) => {
        try {
          verifyWorkspace(workspace, identity);
          if (eligible && config.secretGate === 'required') {
            secretResult = await secretGate(workspace, { signal, ...(sandbox ? { sandbox } : {}) });
            appendEvent(store, 'secret_gate', secretResult);
            if (secretResult.status === 'infrastructure_error') {
              protectionError = {
                code: 'TUIG_E_PREREQUISITE',
                message: secretResult.message ?? 'The required secret gate could not complete.',
                fix: secretResult.fix ?? SECRET_GATE_FIX,
              };
              return { passed: false, infrastructure: true, reason: 'Secret gate unavailable' };
            }
            if (secretResult.status === 'cancelled')
              return { passed: false, reason: 'Cancellation requested' };
            if (secretResult.status !== 'pass')
              return { passed: false, reason: 'Secret gate detected credentials in result files' };
          }
          try {
            if (!approveTests(workspace, testPatterns, store, approver, protectionBaseline))
              return { passed: false, reason: 'Protected test changes denied' };
          } catch (error) {
            if (!(error instanceof ProtectionError)) throw error;
            protectionError = { code: error.code, message: error.message, fix: error.fix };
            return { passed: false, infrastructure: true, reason: error.message };
          }
          if (eligible) {
            contractResult = finalContractCheck(
              root,
              workspace.path,
              checkConfig.checks.map((check) => check.name),
              oracle?.checks ?? [],
              // Receipts are bound to the main repository, never the run worktree (ADR 0051).
              loadReceiptStore(root),
            );
            const unrecorded = contractResult
              ? unrecordedWorktreeQuestions(root, workspace.path, id)
              : [];
            if (unrecorded.length)
              // An agent question without a contract_write record fails closed (ADR 0052).
              contractResult = checkContract(workspace.path, {
                checks: checkConfig.checks.map((check) => check.name),
                hiddenChecks: oracle?.checks ?? [],
                required: true,
                receipts: loadReceiptStore(root),
                inputFindings: unrecorded,
              });
            if (contractResult) {
              appendEvent(store, 'contract_check', contractResult);
              if (contractResult.result !== 'pass')
                return { passed: false, reason: 'Contract traceability check failed' };
            }
          }
          if (oracle && eligible) {
            verifyWorkspace(workspace, identity);
            taskVerdict = await finalOracle(workspace.path, oracle, {
              passEnv,
              ...(sandbox ? { sandbox } : {}),
            });
            appendEvent(store, 'oracle_result', taskVerdict);
            if (taskVerdict.verdict === 'infrastructure_error')
              return {
                passed: false,
                infrastructure: true,
                reason: taskVerdict.code ?? 'TUIG_E_PREREQUISITE',
              };
            return {
              passed: taskVerdict.verdict === 'pass',
              reason: taskVerdict.verdict === 'pass' ? '' : 'Hidden oracle failed',
            };
          }
          verifyWorkspace(workspace, identity);
          return { passed: true };
        } catch (error) {
          if (!(error instanceof ProtectionError)) throw error;
          protectionError = { code: error.code, message: error.message, fix: error.fix };
          appendEvent(store, 'policy_denied', {
            tool: 'workspace_integrity',
            code: error.code,
            reason: error.message,
            next_action: error.fix,
          });
          return { passed: false, infrastructure: true, reason: error.message };
        }
      },
      validate: async () => {
        const checks = [];
        for (const check of checkConfig.checks) {
          // The check command is host-owned trusted configuration, not model text.
          const sequence = appendCheckIntent(store, check);
          const result = await executeCheck(
            workspace.path,
            check,
            {
              passEnv,
              ...(sandbox ? { sandbox } : {}),
              ...(oracle ? { hiddenReadPaths: [oracle.sourceDirectory] } : {}),
            },
            (output) => {
              writeArtifact(store, 'tool-logs/check-' + sequence + '.log', output);
            },
          );
          checks.push(result);
        }
        return { checks };
      },
    });
    const summary = readRun(store).summary as Record<string, unknown>;
    const location = { branch, base: workspace.base, worktree: workspace.path };
    const awaitingHuman =
      result.state === 'AWAITING_HUMAN'
        ? { gate: 'G2' as const, questions: raisedQuestions(readRun(store).events) }
        : undefined;
    const selfHost = pin
      ? {
          ...pin,
          protectedPathsTouched: [
            ...new Set(
              readRun(store)
                .events.filter((event) => event.type === 'test_tamper')
                .flatMap((event) => (Array.isArray(event.data.paths) ? event.data.paths : []))
                .map((path: unknown) =>
                  typeof path === 'string'
                    ? path.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')
                    : path,
                )
                .filter(
                  (path): path is string =>
                    typeof path === 'string' && isProtectedTest(path, selfPatterns),
                ),
            ),
          ].sort(),
        }
      : undefined;
    // Preserve pin evidence even if bounded final-diff attribution cannot complete.
    if (selfHost) writeSummary(store, { ...summary, selfHost });
    if (!protectionError || protectionError.code !== 'TUIG_E_WORKSPACE') {
      verifyWorkspace(workspace, identity);
      if (selfHost) {
        const finalPaths = changedTests(workspace, testPatterns, protectionBaseline);
        selfHost.protectedPathsTouched = [
          ...new Set([
            ...selfHost.protectedPathsTouched,
            ...finalPaths.filter((path) => isProtectedTest(path, selfPatterns)),
          ]),
        ].sort();
      }
      writeArtifact(store, 'diff.patch', diffPatch(workspace));
    }
    writeSummary(store, {
      ...summary,
      id,
      ...location,
      taskId,
      taskVerdict,
      setup,
      secretGate: secretResult,
      ...(contextSetting ? { context: contextSetting } : {}),
      ...(contractResult ? { contractCheck: contractResult } : {}),
      ...(awaitingHuman ? { awaitingHuman } : {}),
      ...(selfHost ? { selfHost } : {}),
      ...(protectionError ? { protectionError } : {}),
      testTamperAttempts: readRun(store)
        .events.filter((e) => e.type === 'test_tamper')
        .reduce((n, e) => n + Number(e.data.count), 0),
      ...(point ? { resumedFrom: point.from } : {}),
    });
    const data = {
      id,
      ...location,
      ...result,
      taskVerdict,
      setup,
      secretGate: secretResult,
      ...(contractResult ? { contractCheck: contractResult } : {}),
      ...(awaitingHuman ? { awaitingHuman } : {}),
      ...(protectionError ? { protectionError } : {}),
    };
    const contractError =
      !protectionError && contractResult?.result === 'fail' && result.state === 'FAILED_VALIDATION'
        ? cliError(
            'TUIG_E_CONTRACT_CHECK',
            `Contract traceability check failed with ${contractResult.findingCount} finding(s).`,
          )
        : !protectionError &&
            result.state === 'ERROR' &&
            result.reason === 'TUIG_E_CONTRACT_RESTORE'
          ? // A contract tool could not undo a failed write (ADR 0052).
            cliError('TUIG_E_CONTRACT_RESTORE')
          : undefined;
    return result.state === 'SUCCEEDED'
      ? envelope('run', data, { status: 'ok' })
      : envelope('run', data, {
          status: 'error',
          ...(protectionError
            ? { error: protectionError }
            : contractError
              ? { error: contractError }
              : {}),
          next_action:
            protectionError?.fix ??
            contractError?.fix ??
            (awaitingHuman ? g2NextAction(id, awaitingHuman.questions) : undefined) ??
            'Inspect ' + CLI_NAME + ' runs show ' + id,
        });
  } catch (error) {
    return commandFailure('run', error);
  } finally {
    terminal?.close?.();
  }
}
import { appendEvent, type RecordStore } from '../../engine/record.js';
function appendCheckIntent(store: RecordStore, check: Check): number {
  return appendEvent(store, 'tool_intent', { name: 'acceptance_check', argv: check.argv }).seq;
}
/**
 * Final-gate findings for questions in the run worktree contract that this run's agent (or a run
 * it resumed) wrote without a contract_write record (ADR 0052). An unloadable contract is left to
 * the contract check itself; unreadable run records fail closed.
 */
function unrecordedWorktreeQuestions(
  repository: string,
  worktree: string,
  id: string,
): ContractFinding[] {
  const file = CONTRACT_DIR + '/' + CONTRACT_FILES.openQuestions;
  let questions;
  try {
    questions = readContract(worktree).contract.openQuestions;
  } catch {
    return [];
  }
  try {
    return unrecordedQuestions(repository, id, questions).map((question) => ({
      rule: 'contract_invalid',
      file,
      id: question,
      message:
        'was written by the run agent but no contract_write event records it; a human must review it',
    }));
  } catch {
    return [
      {
        rule: 'contract_invalid',
        file,
        message: 'the run records could not be read to confirm the agent-written questions',
      },
    ];
  }
}
/** Remove a run's worktree, keeping tuig/run-<id> with any uncommitted final state. */
export function cleanupRun(id: string, cwd = process.cwd()): Envelope {
  try {
    const root = rootAt(cwd);
    trusted(root);
    const run = readRun(existingRecord(root, id));
    const start = run.events.find((e) => e.type === 'run_start');
    const summary = run.summary as { setup?: SetupResult; base?: string } | null;
    const recorded = (start?.data.workspace ??
      (summary?.setup ? { id, base: summary.base } : undefined)) as
      { id?: unknown; base?: unknown } | undefined;
    if (typeof recorded?.base !== 'string') throw adapterError('TUIG_E_WORKSPACE');
    const workspaceId = typeof recorded.id === 'string' ? recorded.id : id;
    // Pinned to the Git directory recorded at run start, when the run got that far (ADR 0063).
    const gitDir = (start?.data.workspaceIdentity as { gitDir?: unknown } | undefined)?.gitDir;
    const result = cleanupWorkspace(
      openWorkspace(
        root,
        workspaceId,
        recorded.base,
        typeof gitDir === 'string' ? gitDir : undefined,
      ),
    );
    return envelope('runs cleanup', { id, ...result }, { status: 'ok' });
  } catch (error) {
    return commandFailure('runs cleanup', error);
  }
}
export function showRun(id: string, cwd = process.cwd()): Envelope {
  try {
    const root = rootAt(cwd);
    trusted(root);
    return envelope('runs show', { id, ...readRun(existingRecord(root, id)) }, { status: 'ok' });
  } catch (error) {
    return commandFailure('runs show', error);
  }
}

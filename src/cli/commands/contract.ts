import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  checkContract,
  loadVisibleChecks,
  type ContractFinding,
} from '../../engine/contract-check.js';
import { CONTRACT_DIR } from '../../engine/contract.js';
import { loadReceiptStore } from '../../engine/receipts.js';
import { loadOracle } from '../../engine/oracle.js';
import {
  isTrusted,
  repositoryIdentity,
  trustFile,
  validateConfig,
} from '../../engine/repository-state.js';
import { envelope, type Envelope } from '../envelope.js';
import { cliError, codedError } from '../errors.js';
import { commandFailure, rootAt } from './run.js';

const TASK_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const COMMAND = 'contract check';

/** Hidden-oracle check names declared by one reviewed task (ADR 0049). Throws when unusable. */
function declaredHiddenChecks(root: string, tasksDir: string | undefined, taskId: string) {
  const taskDir = join(resolve(root, tasksDir ?? '.tuig/tasks'), taskId);
  const task = JSON.parse(readFileSync(join(taskDir, 'task.json'), 'utf8')) as Parameters<
    typeof loadOracle
  >[2] & { id?: unknown; oracleReviewed?: unknown };
  if (!task || typeof task !== 'object' || task.id !== taskId || task.oracleReviewed !== true)
    throw codedError('TUIG_E_ORACLE_REVIEW');
  return loadOracle(root, taskDir, task)?.checks ?? [];
}

/** Read-only traceability gate over `.tuig/contract/`. Never writes contract files. */
export function contractCheckCommand(cwd = process.cwd(), taskId?: string): Envelope {
  try {
    if (taskId !== undefined && !TASK_ID.test(taskId)) throw codedError('TUIG_E_USAGE');
    const root = rootAt(cwd);
    if (!isTrusted(repositoryIdentity(root), trustFile())) throw codedError('TUIG_E_UNTRUSTED');
    let config: unknown;
    try {
      config = JSON.parse(readFileSync(join(root, '.tuig/config.json'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw codedError('TUIG_E_UNCONFIGURED');
      throw error;
    }
    if (validateConfig(config).length) throw codedError('TUIG_E_CONFIG');
    const visible = loadVisibleChecks(root);
    const inputFindings: ContractFinding[] = [...visible.findings];
    const checks = visible.checks;
    let hiddenChecks: string[] = [];
    if (taskId !== undefined) {
      try {
        hiddenChecks = declaredHiddenChecks(
          root,
          (config as { tasksDir?: string }).tasksDir,
          taskId,
        );
      } catch {
        inputFindings.push({
          rule: 'task_invalid',
          file: 'task.json',
          id: taskId,
          message: 'task metadata or its reviewed hidden oracle could not be loaded',
        });
      }
    }
    const data = checkContract(root, {
      checks,
      hiddenChecks,
      inputFindings,
      receipts: loadReceiptStore(root),
    });
    if (data.result === 'pass') return envelope(COMMAND, data, { status: 'ok' });
    if (data.result === 'not_applicable')
      return envelope(COMMAND, data, {
        status: 'ok',
        next_action:
          'Not applicable: there is no ' +
          CONTRACT_DIR +
          '/ directory. Add one as described in docs/reference/contract.md to enable the gate.',
      });
    const summary = Object.entries(data.byRule)
      .map(([rule, count]) => rule + ' ' + count)
      .join(', ');
    const error = cliError(
      'TUIG_E_CONTRACT_CHECK',
      `Contract traceability check failed with ${data.findingCount} finding(s): ${summary}.`,
    );
    return envelope(COMMAND, data, { status: 'error', error, next_action: error.fix });
  } catch (error) {
    return commandFailure(COMMAND, error);
  }
}

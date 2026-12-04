import { createInterface } from 'node:readline/promises';
import { readContract } from '../../engine/contract.js';
import {
  commitHumanVerb,
  escapeText,
  gateStatus,
  prepareHumanVerb,
  type HumanRequest,
} from '../../engine/human-verbs.js';
import {
  humanAuthor,
  loadReceiptStore,
  readReceipts,
  receiptFile,
  type ReceiptVia,
} from '../../engine/receipts.js';
import { isTrusted, repositoryIdentity, trustFile } from '../../engine/repository-state.js';
import { envelope, type Envelope } from '../envelope.js';
import { cliError, codedError, ERRORS, type ErrorCode } from '../errors.js';
import { CLI_NAME } from '../name.js';
import { rootAt } from './run.js';

/** Where the human reads the exact item and types the confirmation. */
export type HumanTerminal = {
  write(text: string): void;
  question(prompt: string): Promise<string>;
};
export type HumanCommandOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** null or absent: no terminal, so only TUIG_HUMAN_CI=1 can authorise the verb. */
  terminal?: HumanTerminal | null;
  receiptFile?: string;
  author?: string;
};

const COMMANDS = {
  accept: 'contract accept',
  reject: 'contract reject',
  answer: 'contract answer',
  approve: 'gate approve',
} as const;

/** A prompt on stderr reading stdin, only when both are terminals (like tuig trust). */
export function stdioTerminal(): HumanTerminal | null {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return null;
  return {
    write: (text) => {
      process.stderr.write(text);
    },
    question: async (prompt) => {
      const reader = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await reader.question(prompt);
      } finally {
        reader.close();
      }
    },
  };
}

/** Exactly TUIG_HUMAN_CI=1 authorises non-interactive use; any other value does not. */
export function humanOptIn(env: NodeJS.ProcessEnv): boolean {
  return env.TUIG_HUMAN_CI === '1';
}

function failure(command: string, error: unknown): Envelope {
  const code = (error as { code?: unknown })?.code;
  const known = typeof code === 'string' && Object.hasOwn(ERRORS, code);
  const diagnostic = known
    ? cliError(code as ErrorCode, (error as Error).message || undefined)
    : cliError('TUIG_E_CONFIG', error instanceof Error ? error.message : String(error));
  return envelope(
    command,
    {},
    {
      status: ['TUIG_E_UNTRUSTED', 'TUIG_E_UNCONFIGURED'].includes(diagnostic.code)
        ? 'unconfigured'
        : 'error',
      error: diagnostic,
      next_action: diagnostic.fix,
    },
  );
}

function trustedRoot(cwd: string, env: NodeJS.ProcessEnv): string {
  const root = rootAt(cwd);
  if (!isTrusted(repositoryIdentity(root), trustFile(env))) throw codedError('TUIG_E_UNTRUSTED');
  return root;
}

/**
 * Human-only verbs (ADR 0051). Never agent tools. They need a person at a terminal who sees the
 * exact item and the repository identity and types `y`, or the explicit TUIG_HUMAN_CI=1 opt-in.
 */
export async function humanVerbCommand(
  request: HumanRequest,
  options: HumanCommandOptions = {},
): Promise<Envelope> {
  const command = COMMANDS[request.verb];
  try {
    const env = options.env ?? process.env;
    const terminal = options.terminal ?? null;
    const via: ReceiptVia | undefined = humanOptIn(env)
      ? 'TUIG_HUMAN_CI'
      : terminal
        ? 'interactive'
        : undefined;
    if (!via) throw codedError('TUIG_E_HUMAN_REQUIRED');
    const root = trustedRoot(options.cwd ?? process.cwd(), env);
    const file = options.receiptFile ?? receiptFile(env);
    // Unusable receipt state fails before the human is asked anything.
    readReceipts(file);
    const author = options.author ?? humanAuthor();
    const prepared = prepareHumanVerb(root, request);
    if (via === 'interactive' && terminal) {
      terminal.write(
        prepared.display + '\n' + escapeText('Recorded as ' + author + ' (interactive).') + '\n',
      );
      const answer = await terminal.question(prepared.prompt);
      if (answer.trim().toLowerCase() !== 'y') throw codedError('TUIG_E_HUMAN_DECLINED');
    }
    const result = commitHumanVerb(prepared, { via, author, file });
    return envelope(command, result, { status: 'ok' });
  } catch (error) {
    return failure(command, error);
  }
}

/** Read-only: each gate's latest approval in this repository against the current contract. */
export function gateStatusCommand(
  cwd = process.cwd(),
  options: { env?: NodeJS.ProcessEnv; receiptFile?: string } = {},
): Envelope {
  const command = 'gate status';
  try {
    const env = options.env ?? process.env;
    const root = trustedRoot(cwd, env);
    const { contract } = readContract(root);
    const gates = gateStatus(
      contract,
      loadReceiptStore(root, options.receiptFile ?? receiptFile(env)),
    );
    const pending = gates.filter((gate) => gate.status !== 'approved').map((gate) => gate.gate);
    return envelope(
      command,
      { gates },
      pending.length
        ? {
            status: 'ok',
            next_action: `Not approved: ${pending.join(', ')}. A human reviews the contract and runs ${CLI_NAME} gate approve <gate> at a terminal.`,
          }
        : { status: 'ok' },
    );
  } catch (error) {
    return failure(command, error);
  }
}

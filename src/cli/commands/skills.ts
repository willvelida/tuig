import { skillsDiff } from '../../engine/skills.js';
import { envelope, type Envelope } from '../envelope.js';
import { cliError } from '../errors.js';
import { CLI_NAME } from '../name.js';

const COMMAND = 'skills diff';

/**
 * Read-only: compares installed skills with `.tuig/skills.lock.json` and the skills bundled in
 * this binary, and shows each difference. It never writes a skill or the lock (ADR 0054).
 */
export function skillsDiffCommand(cwd = process.cwd()): Envelope {
  let data: ReturnType<typeof skillsDiff>;
  try {
    data = skillsDiff(cwd);
  } catch (cause) {
    const error = cliError('TUIG_E_CONFIG', cause instanceof Error ? cause.message : String(cause));
    return envelope(COMMAND, {}, { status: 'error', error, next_action: error.fix });
  }
  const drift = data.skills.filter(
    (skill) => skill.status === 'modified' || skill.status === 'missing' || skill.errors.length,
  );
  const updates = data.skills.filter(
    (skill) => skill.status === 'update_available' || skill.status === 'not_installed',
  );
  if (drift.length)
    return envelope(COMMAND, data, {
      status: 'degraded',
      next_action:
        'Review the drift in ' +
        drift.map((skill) => skill.path).join(', ') +
        '. Restore the locked file, or have a human remove the skill directory and run ' +
        CLI_NAME +
        ' init to reinstall the bundled version.',
    });
  if (updates.length)
    return envelope(COMMAND, data, {
      status: 'ok',
      next_action:
        'Updates are shown, never applied. To adopt one, a human removes the skill directory and runs ' +
        CLI_NAME +
        ' init.',
    });
  return envelope(COMMAND, data, { status: 'ok' });
}

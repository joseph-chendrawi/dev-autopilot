import { CommandError } from './git.js';
import { UsageError } from './load.js';
import { adoptCommand } from './commands/adopt.js';
import { doneCommand } from './commands/done.js';
import { preflightCommand } from './commands/preflight.js';
import { retryCommand } from './commands/retry.js';
import { runCommand } from './commands/run.js';
import { setupCommand } from './commands/setup.js';
import { statusCommand } from './commands/status.js';
import { telegramSetupCommand } from './commands/telegram-setup.js';
import { validateCommand } from './commands/validate.js';

const USAGE = `autopilot — runs roadmap files step by step

usage:
  autopilot validate <roadmap>        parse and validate roadmaps/<roadmap>.md
  autopilot setup [--create-base]     clone repos into repos/ and check out the base branch
  autopilot preflight <roadmap>       run the roadmap's Preflight commands on the base branch
  autopilot run <roadmap> [--only <step>] [--no-merge] [--no-review]
                                      run every ready step: session, verify, verifier, PR, checks, merge, tag
  autopilot status <roadmap>          show each step's state and what it waits on
  autopilot done <roadmap> <step>     mark a waiting gated step done, then continue the run
  autopilot retry <roadmap> <step>    put a blocked step back to pending, then continue the run
  autopilot adopt <roadmap> <step> --commit <sha>
                                      a step done by hand: tag the commit on the base branch, mark the step merged
  autopilot telegram-setup            store the bot token and chat id in .env and send a test message
`;

const commands: Record<string, (args: string[]) => number | Promise<number>> = {
  validate: validateCommand,
  setup: setupCommand,
  preflight: preflightCommand,
  run: runCommand,
  status: statusCommand,
  done: doneCommand,
  retry: retryCommand,
  adopt: adoptCommand,
  'telegram-setup': telegramSetupCommand,
};

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    process.stdout.write(USAGE);
    return cmd ? 0 : 2;
  }
  const fn = commands[cmd];
  if (!fn) {
    process.stderr.write(`unknown command: ${cmd}\n\n${USAGE}`);
    return 2;
  }
  try {
    return await fn(rest);
  } catch (e) {
    if (e instanceof UsageError || e instanceof CommandError) {
      process.stderr.write(`error: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});

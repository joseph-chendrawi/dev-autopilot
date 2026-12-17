import { CommandError } from './git.js';
import { UsageError } from './load.js';
import { preflightCommand } from './commands/preflight.js';
import { runCommand } from './commands/run.js';
import { setupCommand } from './commands/setup.js';
import { statusCommand } from './commands/status.js';
import { validateCommand } from './commands/validate.js';

const USAGE = `autopilot — runs roadmap files step by step

usage:
  autopilot validate <roadmap>        parse and validate roadmaps/<roadmap>.md
  autopilot setup [--create-base]     clone repos into repos/ and check out the base branch
  autopilot preflight <roadmap>       run the roadmap's Preflight commands on the base branch
  autopilot run <roadmap> [--only <step>] [--no-merge]
                                      run every ready step: session, verify, verifier, PR, merge, tag
  autopilot status <roadmap>          show each step's state and what it waits on
`;

const commands: Record<string, (args: string[]) => number> = {
  validate: validateCommand,
  setup: setupCommand,
  preflight: preflightCommand,
  run: runCommand,
  status: statusCommand,
};

function main(argv: string[]): number {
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
    return fn(rest);
  } catch (e) {
    if (e instanceof UsageError || e instanceof CommandError) {
      process.stderr.write(`error: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
}

process.exitCode = main(process.argv.slice(2));

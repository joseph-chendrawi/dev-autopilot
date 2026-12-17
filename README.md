# autopilot

Runs a roadmap file step by step: each step becomes a Claude Code session, a verify run, a PR and a merge, with human gates in between.
Design: `docs/SPEC.md`. Roadmap format: `templates/roadmap.md`. First roadmap: `roadmaps/socket.md`.

## Status

Stage 1 of the build order in the spec: config, roadmap parser and validator, `setup`, `preflight`, state file and `status`.
`run`, `done`, `retry`, notifications and reports do not exist yet.

## Setup

Node 22. `npm install` once; the CLI runs with `tsx`, there is no build step.

```bash
npm install
npm test
./autopilot validate socket
```

## Commands

| Command | What it does |
|---|---|
| `./autopilot validate <roadmap>` | Parse and validate `roadmaps/<roadmap>.md`; print the step count per mode and every problem found, with its step id. Exit 1 on problems. |
| `./autopilot setup [--create-base]` | Clone each repo in `automation.json` into `repos/<folder>` if missing, fetch, check out `base` and fast-forward it. If `base` is missing on the remote: without the flag, report it and exit 1; with the flag, push it from `baseFrom` first. `baseFrom` is never changed. |
| `./autopilot preflight <roadmap>` | For each repo with Preflight commands: refuse a dirty clone, update `base`, run each line separately with bash from the repo root, write the full output to `logs/<roadmap>/`, print pass or fail per line. Runs every repo even after a failure; exit 1 if any line failed. |
| `./autopilot status <roadmap>` | Create `state/<roadmap>.json` if missing (every step `pending`), add entries for steps new in the roadmap, then print one row per step: id, mode, state, depends, and whether it is ready or what it waits on. |

`<roadmap>` is the file name without `.md`, which is also the name used in state files, logs and tags.

## Layout

```
automation.json      repos (url, base, baseFrom) and runner settings
autopilot            CLI wrapper (bash → tsx src/cli.ts)
docs/SPEC.md         the design
templates/roadmap.md roadmap format and writing rules
roadmaps/<name>.md   roadmaps
src/
  cli.ts             command dispatch
  config.ts          automation.json
  roadmap.ts         roadmap parser (line based, code-fence aware)
  validate.ts        roadmap validator
  state.ts           state/<name>.json
  git.ts             git and shell helpers
  commands/          validate, setup, preflight, status
test/                node:test unit tests; test/fixtures/ holds small bad roadmaps
repos/               runner clones (gitignored)
state/               runner state per roadmap (gitignored)
logs/                preflight output (gitignored)
```

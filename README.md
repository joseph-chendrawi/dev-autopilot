# autopilot

Runs a roadmap file step by step: each step becomes a Claude Code session, a verify run, a PR and a merge, with human gates in between.
Design: `docs/SPEC.md`. Roadmap format: `templates/roadmap.md`. First roadmap: `roadmaps/socket.md`.

## Status

Stages 1 and 2 of the build order in the spec: config, roadmap parser and validator, `setup`, `preflight`, state file, `status`, and `run` for auto steps without CI (implementer, verify, verifier, PR, merge, tag).
Not yet: handling of GitHub checks (a PR that reports checks is left open), `done`, `retry`, `--no-review`, notifications and reports.

## Setup

Node 22. `npm install` once; the CLI runs with `tsx`, there is no build step. `claude` and `gh` must be on PATH and logged in.

```bash
npm install
npm test
./autopilot validate socket
./autopilot setup
./autopilot preflight socket
./autopilot run socket --only 0a
```

## Commands

| Command | What it does |
|---|---|
| `./autopilot validate <roadmap>` | Parse and validate `roadmaps/<roadmap>.md`; print the step count per mode and every problem found, with its step id. Exit 1 on problems. |
| `./autopilot setup [--create-base]` | Clone each repo in `automation.json` into `repos/<folder>` if missing, fetch, check out `base` and fast-forward it. If `base` is missing on the remote: without the flag, report it and exit 1; with the flag, push it from `baseFrom` first. `baseFrom` is never changed. Then copy each `localFiles` entry from `localFilesFrom` into the clone when missing or different; a file that git tracks or that is not gitignored in the clone is refused (exit 1). Nothing not listed is copied. |
| `./autopilot preflight <roadmap>` | For each repo with Preflight commands: refuse a dirty clone, update `base`, run each line separately with bash from the repo root, write the full output to `logs/<roadmap>/`, print pass or fail per line. Runs every repo even after a failure; exit 1 if any line failed. |
| `./autopilot run <roadmap> [--only <step>] [--no-merge]` | Run every ready step in file order (see below). `--only` runs one step and stops. `--no-merge` stops every step at the open PR. Exit 0 when nothing is left to do without a human, 1 when the run stopped because Claude Code or the runner failed. |
| `./autopilot status <roadmap>` | Create `state/<roadmap>.json` if missing (every step `pending`), add entries for steps new in the roadmap, then print one row per step: id, mode, state, rounds used, PR number, depends, and whether it is ready or what it waits on (with the blocked or last-failure reason). |

`<roadmap>` is the file name without `.md`, which is also the name used in state files, logs and tags.

## How `run` works

The roadmap is re-read and the state file saved after every phase. A step is ready when its state is `pending` (or `running`, left by a crashed run) and every `depends` step is `merged` or `done`. Steps run one at a time, in file order; one `run` at a time per roadmap.

**gated** steps become `waiting` and the Gate text is printed. **review** steps run like auto with `--no-merge` forced. **auto** steps:

1. **Branch.** Discard any uncommitted changes in the runner's clone (left by a crash), fetch and fast-forward `base`, delete a leftover local or remote step branch, create the step branch from `base`. The branch is the step's `branch` field, or `step/<roadmap>/<id>` when it is `none`.
2. **Implementer.** A headless Claude Code session in the clone root, prompt on stdin, built from `prompts/implementer.md` plus the roadmap's Context (All repos and the step's repo), Goal, Prompt, Done when and Verify. It may only edit files and must end with a `## PR note`. The session id is kept for follow-ups.
3. **Guard.** After the session: still on the step branch, no new commits, no changed refs (branches, tags, stash, remote-tracking), sibling clones untouched. The runner undoes what it can (checks the branch out again, turns commits back into working-tree changes, restores the sibling) and the round fails. A session that changed nothing fails the round too.
4. **Verify.** Each Verify line runs separately with bash from the repo root, as in preflight; every line must exit 0.
5. **Verifier.** A second, fresh session with read and search tools only, prompt from `prompts/verifier.md`: Goal, Done when, each Verify command with its output, and the full diff against `base` (tracked and untracked files). It answers `{ pass, reasons, followUp }`. A non-JSON answer is retried once; a working tree that changed while it ran is a runner error.
6. **Follow-up.** On a failed round, the same implementer session is resumed with `prompts/follow-up.md` holding the failing Verify output, the verifier's reasons and follow-up, or the guard findings; then back to 3. After `maxFollowUps` follow-ups the step is `blocked` with a one-line reason; its work stays as a `wip:` commit on the local step branch (never pushed) and the run continues with other ready steps.
7. **PR.** The runner commits everything as `<branch type>: <step title> (<roadmap> <id>)` (`fix/...` → `fix`), pushes the branch and opens a PR into `base` with `gh`. Body: the implementer's final note plus a verify summary. State `pr-open`.
8. **Merge.** Unless `--no-merge` or review: wait `checkGraceSeconds`, read the PR's checks. None: merge with the configured method, delete the branch, tag the merge commit `auto/<roadmap>/<id>`, push the tag, fast-forward `base` in the clone, state `merged`. Checks reported: left `pr-open` with a reason; check handling arrives in stage 3.

On every loop, `pr-open` steps are looked up on GitHub: merged there → tagged and `merged`; closed without merge → `blocked`.

If Claude Code itself fails (not logged in, usage limit, crash, no JSON, timeout after `sessionTimeoutMinutes`), the round is not counted: the step goes back to `pending` with the reason and the run stops with exit 1. The next `run` starts that step again from a clean branch.

### Exact session command lines

Prompt always on stdin; cwd is the clone root.

```bash
# implementer (round 1)
claude -p --output-format json --permission-prompts none --strict-mcp-config --disable-slash-commands --permission-mode bypassPermissions
# follow-up (later rounds, same session)
claude -p --output-format json --permission-prompts none --strict-mcp-config --disable-slash-commands --permission-mode bypassPermissions --resume <session-id>
# verifier (fresh, read-only)
claude -p --output-format json --permission-prompts none --strict-mcp-config --disable-slash-commands --restricted --tools Read,Grep,Glob --permission-mode dontAsk --no-session-persistence --json-schema '{"type":"object","properties":{"pass":{"type":"boolean"},"reasons":{"type":"array","items":{"type":"string"}},"followUp":{"type":"string"}},"required":["pass","reasons","followUp"],"additionalProperties":false}'
```

Sessions get the runner's environment with credentials hidden: `CLOUDSDK_CONFIG`, `XDG_CONFIG_HOME` and `DOCKER_CONFIG` point at empty folders under `logs/.session-config/` (so gcloud, gh and its git credential helper, firebase-tools and docker find no login), and `GOOGLE_APPLICATION_CREDENTIALS`, `FIREBASE_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` and `CLAUDE_CODE_MESSAGING_TOKEN` are removed. `--strict-mcp-config` keeps the user's MCP servers out of the session. Verify lines run with the runner's full environment, as preflight does.

### Logs

```
logs/<roadmap>/<step>/
  round-<n>/implementer-prompt.md     prompt sent (round 1: implementer, later: follow-up)
  round-<n>/implementer-command.txt   the exact command line and cwd
  round-<n>/implementer.json          raw JSON from Claude Code (+ .stderr.txt)
  round-<n>/verify-<k>.log            output of Verify line k
  round-<n>/verifier-prompt.md, verifier.json, verdict.json
  round-<n>/failure.md                what was fed back as the follow-up
  pr-body.md
```

## Layout

```
automation.json      repos (url, base, baseFrom, localFilesFrom, localFiles) and runner settings
autopilot            CLI wrapper (bash → tsx src/cli.ts)
docs/SPEC.md         the design
templates/roadmap.md roadmap format and writing rules
roadmaps/<name>.md   roadmaps
prompts/             implementer.md, follow-up.md, verifier.md ({{placeholders}} filled by the runner)
src/
  cli.ts             command dispatch
  config.ts          automation.json
  paths.ts           ROOT (code) and HOME (data; AUTOPILOT_HOME overrides it, used by tests)
  roadmap.ts         roadmap parser (line based, code-fence aware)
  validate.ts        roadmap validator
  state.ts           state/<name>.json
  git.ts             git and shell helpers (refs snapshot, tree fingerprint, diff with untracked files)
  localfiles.ts      copying gitignored local files into clones
  claude.ts          headless Claude Code sessions: flags, hidden environment, JSON result, verdict parsing
  gh.ts              gh pr create / view / merge
  prompts.ts         prompt templates
  commands/          validate, setup, preflight, status, run
test/                node:test tests; test/fixtures/ holds small bad roadmaps;
                     test/fakes/ holds the fake `claude` and `gh` that drive `run` end to end against a bare repo
repos/               runner clones (gitignored)
state/               runner state per roadmap (gitignored)
logs/                preflight and run output (gitignored)
```

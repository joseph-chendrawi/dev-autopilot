# autopilot

Runs a roadmap file step by step: each step becomes a Claude Code session, a verify run, a PR, a wait for GitHub checks and a merge, with human gates in between and Telegram messages when a human is needed.
Design: `docs/SPEC.md`. Roadmap format: `templates/roadmap.md`. First roadmap: `roadmaps/socket.md`.

## Status

Stages 1 to 4 of the build order in the spec are built (2026-12-17): config, roadmap parser and validator, `setup`, `preflight`, state file, `status`, `run` (implementer, verify, verifier, PR, checks, merge, tag, usage-limit pauses), `done`, `retry`, `adopt`, Telegram notifications, `telegram-setup`, reports and `--no-review`.

**Warning: never work a roadmap by hand and with the runner at the same time.** The runner deletes and recreates its step branches, merges into the base branch and tags merge commits. If you do a step by hand, do it while no `run` is active, then record it with `adopt` so the runner does not do it again. A remote branch with a step's name that the runner did not create blocks that step (see branch safety below).

## Setup

Node 22. `npm install` once; the CLI runs with `tsx`, there is no build step. `claude` and `gh` must be on PATH and logged in.

```bash
npm install
npm test
./autopilot validate socket
./autopilot setup
./autopilot preflight socket
./autopilot telegram-setup
./autopilot run socket --only 0a
```

Run `run` inside `tmux` (or a service) so a dropped connection does not kill it.

## Commands

| Command | What it does |
|---|---|
| `./autopilot validate <roadmap>` | Parse and validate `roadmaps/<roadmap>.md`; print the step count per mode and every problem found, with its step id. Exit 1 on problems. |
| `./autopilot setup [--create-base]` | Clone each repo in `automation.json` into `repos/<folder>` if missing, fetch, check out `base` and fast-forward it. If `base` is missing on the remote: without the flag, report it and exit 1; with the flag, push it from `baseFrom` first. `baseFrom` is never changed. Then copy each `localFiles` entry from `localFilesFrom` into the clone when missing or different; a file that git tracks or that is not gitignored in the clone is refused (exit 1). Nothing not listed is copied. |
| `./autopilot preflight <roadmap>` | For each repo with Preflight commands: refuse a dirty clone, update `base`, run each line separately with bash from the repo root, write the full output to `logs/<roadmap>/`, print pass or fail per line. Runs every repo even after a failure; exit 1 if any line failed. |
| `./autopilot run <roadmap> [--only <step>] [--no-merge] [--no-review]` | Run every ready step in file order (see below). `--only` runs one step and stops. `--no-merge` stops every step at the open PR. `--no-review` merges review steps like auto steps and writes a fuller report entry. Exit 0 when nothing is left to do without a human, 1 when the run stopped because Claude Code or the runner failed. |
| `./autopilot status <roadmap>` | Create `state/<roadmap>.json` if missing (every step `pending`), add entries for steps new in the roadmap, then print one row per step: id, mode, state, rounds used, PR number, depends, and whether it is ready or what it waits on (with the blocked or last-failure reason). |
| `./autopilot done <roadmap> <step> [--no-merge] [--no-review]` | Only for a gated step in state `waiting`: mark it `done`, then continue the run (same loop as `run`). |
| `./autopilot retry <roadmap> <step> [--no-merge] [--no-review]` | Only for a `blocked` step: put it back to `pending`, then continue the run. Refused when a remote branch with the step's name exists that the runner did not create. The step restarts from a clean branch; a recorded leftover remote branch (and its PR) is deleted. |
| `./autopilot adopt <roadmap> <step> --commit <sha>` | For a step done by hand. The commit must already be on `origin/<base>`. Tags it `auto/<roadmap>/<step>`, pushes the tag, sets the step to `merged` with reason `adopted` whatever its previous state, deletes a leftover local step branch, and appends a report entry. A remote step branch is left alone. |
| `./autopilot telegram-setup` | Asks for the bot token without echoing it, finds the chat id from the bot's latest update, writes `.env` (mode 600, other keys kept) and sends a test message. |

`<roadmap>` is the file name without `.md`, which is also the name used in state files, logs, reports and tags.

## How `run` works

The roadmap is re-read and the state file saved after every phase. A step is ready when its state is `pending` (or `running`, left by a crashed run) and every `depends` step is `merged` or `done`. Steps run one at a time, in file order; one `run` at a time per roadmap. On every loop, `pr-open` steps are looked up on GitHub: merged there → tagged, reported and `merged`; closed without merge → `blocked`; still open and the step merges itself (auto, or review under `--no-review`, and not `--no-merge`) → the run continues that step from its merge phase (checks, follow-ups, merge) without a new implementer session, so an interrupted wait for checks is resumed by the next `run`.

**gated** steps become `waiting`, the Gate text is printed and sent by Telegram; `done` finishes them. **review** steps run like auto but stop at the open PR with a Telegram message, unless `--no-review`. **auto** steps:

1. **Branch.** Discard any uncommitted changes in the runner's clone (left by a crash), fetch and fast-forward `base`, delete a leftover local step branch, create the step branch from `base`. The branch is the step's `branch` field, or `step/<roadmap>/<id>` when it is `none`. **Branch safety:** a remote branch with that name is deleted only when the state file records that the runner pushed it (`createdBranches`); otherwise the step is `blocked` with the reason, and `retry` refuses until the branch is gone or renamed.
2. **Implementer.** A headless Claude Code session in the clone root, prompt on stdin, built from `prompts/implementer.md` plus the roadmap's Context (All repos and the step's repo), Goal, Prompt, Done when and Verify. It may only edit files; every git command that changes state (`stash`, `commit`, `checkout`, `switch`, `reset`, `restore`, `clean`, `rebase`, `merge`, `tag`, `push`, `add`, `branch`) is forbidden by the prompt and caught by the guard. Its final message must be only the PR note, starting with `## PR note`; the runner keeps that section alone (and drops any "Generated with Claude Code" line). The session id is kept for follow-ups.
3. **Guard.** After the session: still on the step branch, no new commits, no changed refs (branches, tags, stash, remote-tracking), sibling clones untouched. The runner undoes what it can (checks the branch out again, turns commits back into working-tree changes, restores the sibling) and the round fails. A session that changed nothing fails the round too.
4. **Verify.** Each Verify line runs separately with bash from the repo root, as in preflight; a line is printed when Verify starts and one per line with its result; every line must exit 0.
5. **Verifier.** A second, fresh session with read and search tools only, prompt from `prompts/verifier.md`: Goal, Done when, each Verify command with its output, and the full diff against `base` (tracked and untracked files). It answers `{ pass, reasons, followUp }`. A non-JSON answer is retried once; a working tree that changed while it ran is a runner error.
6. **Follow-up.** On a failed round, the same implementer session is resumed with `prompts/follow-up.md` holding the failing Verify output, the verifier's reasons and follow-up, the guard findings, or the failing check output; then back to 3. After `maxFollowUps` follow-ups the step is `blocked` with a one-line reason and a Telegram message; its unpushed work stays as a `wip:` commit on the local step branch and the run continues with other ready steps.
7. **PR.** The runner commits everything as `<branch type>: <step title> (<roadmap> <id>)` (`fix/...` → `fix`), records the branch in state, pushes it and opens a PR into `base` with `gh`. Body: the PR note plus a verify summary (also kept in `logs/<roadmap>/<step>/pr-body.md`). State `pr-open`. For a review step without `--no-review`, or with `--no-merge`, the step stops here.
8. **Checks.** Wait `checkGraceSeconds`, then read the PR's checks (`gh pr view --json statusCheckRollup`). None: merge. Some: wait up to `checkTimeoutMinutes`, polling every `checkPollSeconds`. All green: merge. Any red, or the timeout: fetch the failing output (`gh run view --job <id> --log-failed` for GitHub Actions jobs) and resume the implementer session with it as a follow-up (counts against `maxFollowUps`); the fix is committed and pushed to the same PR, then the checks are waited for again.
9. **Merge.** Merge with the configured method, delete the branch, tag the merge commit `auto/<roadmap>/<id>`, push the tag, fast-forward `base` in the clone, append an entry to `reports/<roadmap>.md`, state `merged`. Under `--no-review` a review step is merged the same way and a Telegram message says it was merged without review.

### Claude Code failures and pauses

A temporary failure (usage limit, rate limit, API overload or 5xx, network error) does not stop the run: one Telegram message, then the same session call is retried every `pauseRetryMinutes` (30) for up to `pauseMaxHours` (12), resuming the step where it was; after that the run stops with a clear message. Any other failure (not logged in, crash, no JSON result, timeout after `sessionTimeoutMinutes`) is not counted as a round: the step goes back to `pending` with the reason and the run stops with exit 1. The next `run` starts that step again from a clean branch.

### Following a session

Every session writes a readable live log, one line per event (the tool used and a short summary: the command, the file, the pattern; tool results as a line count and a snippet). The runner prints its path when the session starts:

```
[07:05:01] 0a: round 1: implementer session; follow it with: tail -f logs/socket/0a/round-1/implementer.live.log
```

so in another terminal:

```bash
tail -f logs/socket/0a/round-1/implementer.live.log
```

While a session runs, the runner also prints a heartbeat every `heartbeatSeconds` (180): elapsed time, tool calls so far and the last tool call.

### Exact session command lines

Prompt always on stdin; cwd is the clone root. Output is `stream-json` (one JSON event per line, which needs `--verbose` in print mode); its last line is the same result object `--output-format json` would print.

```bash
# implementer (round 1)
claude -p --output-format stream-json --verbose --permission-prompts none --strict-mcp-config --disable-slash-commands --permission-mode bypassPermissions
# follow-up (later rounds, same session)
claude -p --output-format stream-json --verbose --permission-prompts none --strict-mcp-config --disable-slash-commands --permission-mode bypassPermissions --resume <session-id>
# verifier (fresh, read-only)
claude -p --output-format stream-json --verbose --permission-prompts none --strict-mcp-config --disable-slash-commands --restricted --tools Read,Grep,Glob --permission-mode dontAsk --no-session-persistence --json-schema '{"type":"object","properties":{"pass":{"type":"boolean"},"reasons":{"type":"array","items":{"type":"string"}},"followUp":{"type":"string"}},"required":["pass","reasons","followUp"],"additionalProperties":false}'
```

Sessions get the runner's environment with credentials hidden: `CLOUDSDK_CONFIG`, `XDG_CONFIG_HOME` and `DOCKER_CONFIG` point at empty folders under `logs/.session-config/` (so gcloud, gh and its git credential helper, firebase-tools and docker find no login), and `GOOGLE_APPLICATION_CREDENTIALS`, `FIREBASE_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, `CLAUDE_CODE_MESSAGING_TOKEN`, `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are removed. `--strict-mcp-config` keeps the user's MCP servers out of the session. Verify lines run with the runner's full environment, as preflight does.

### gh

Every `gh` read asks for explicit `--json` fields: on this machine a bare `gh pr view` fails with a "Projects (classic) is being deprecated" GraphQL error. `gh pr create`, `gh pr merge` and `gh run view --log-failed` have no JSON output and are used as they are.

## Telegram notifications

Messages: a gated step waiting (step, title, the Gate checklist, the `done` command), a review PR waiting (link), a step blocked (reason, the `retry` command), a usage-limit pause, a review step merged without review, and the end of a run (stopped or finished, with the step counts). A failed send is logged and never breaks the run. Every message is also appended to `logs/<roadmap>/notifications.log`. Without `.env` the run prints one warning and sends nothing. `notify` in `automation.json` must be `"telegram"`; anything else disables messages.

Setup:

1. In Telegram, talk to `@BotFather`, send `/newbot`, follow the prompts and copy the token it gives you.
2. Open a chat with your new bot and send it any message (the setup reads the chat id from that message).
3. On the machine that runs autopilot: `./autopilot telegram-setup`, paste the token (it is not echoed). It writes `.env` with `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` (mode 600, gitignored) and sends a test message.

The token is never printed or logged; sessions do not see it. `TELEGRAM_API_BASE` overrides the API base URL (used by the tests).

## Reports

`reports/<roadmap>.md` gets one entry per merged step, whichever way it was merged (by the runner, on GitHub by a human, or adopted): date, mode and how it was merged, PR link, merge commit, tag, rounds used, what changed (the PR note) and the verify result (the runner's verify summary and the verifier's reasons). A review step merged under `--no-review` also lists the judgment calls from the PR note (the implementer is asked to add a **Judgment calls** section for review steps) and how to undo the step (revert that PR's merge commit). A gate that deploys such a step should read its entry first.

### Logs

```
logs/<roadmap>/<step>/
  round-<n>/implementer-prompt.md     prompt sent (round 1: implementer, later: follow-up)
  round-<n>/implementer-command.txt   the exact command line and cwd
  round-<n>/implementer.live.log      readable live log (tail -f it)
  round-<n>/implementer.jsonl         every stream-json event
  round-<n>/implementer.json          the result event
  round-<n>/implementer.stderr.txt
  round-<n>/implementer-retry<k>.*    the same, for a retry after a usage-limit pause
  round-<n>/verify-<k>.log            output of Verify line k
  round-<n>/verifier-prompt.md, verifier.live.log, verifier.jsonl, verifier.json, verdict.json
  round-<n>/failure.md                what was fed back as the follow-up
  round-<n>/checks-failure.md         the failing check output fed back, when checks were red
  pr-body.md
logs/<roadmap>/notifications.log      every Telegram message sent (or attempted)
```

## Config: automation.json

`repos` (url, base, baseFrom, localFilesFrom, localFiles), `maxFollowUps`, `merge` (squash | merge | rebase), `checkGraceSeconds`, `checkTimeoutMinutes`, `sessionTimeoutMinutes`, `notify` ("telegram" or anything else for none), and optional `checkPollSeconds` (30), `heartbeatSeconds` (180, 0 disables), `pauseRetryMinutes` (30), `pauseMaxHours` (12).

## Layout

```
automation.json      repos and runner settings
.env                 gitignored: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (written by telegram-setup)
autopilot            CLI wrapper (bash → tsx src/cli.ts)
docs/SPEC.md         the design
templates/roadmap.md roadmap format and writing rules
roadmaps/<name>.md   roadmaps
reports/<name>.md    one entry per merged step
prompts/             implementer.md, follow-up.md, verifier.md ({{placeholders}} filled by the runner)
src/
  cli.ts             command dispatch
  config.ts          automation.json
  paths.ts           ROOT (code) and HOME (data; AUTOPILOT_HOME overrides it, used by tests)
  roadmap.ts         roadmap parser (line based, code-fence aware)
  validate.ts        roadmap validator
  state.ts           state/<name>.json, including the branches the runner created
  git.ts             git and shell helpers (refs snapshot, tree fingerprint, diff with untracked files)
  localfiles.ts      copying gitignored local files into clones
  claude.ts          headless Claude Code sessions: flags, hidden environment, stream-json, live log, result, PR note
  livelog.ts         one readable line per stream event
  gh.ts              gh pr create / view / merge, check normalisation, failing check logs
  env.ts             .env reading and writing
  notify.ts          Telegram bot API and the per-run notifier
  report.ts          report entries
  prompts.ts         prompt templates
  commands/          validate, setup, preflight, status, run, done, retry, adopt, telegram-setup
test/                node:test tests; test/fixtures/ holds small bad roadmaps and a snapshot of the socket roadmap;
                     test/fakes/ holds the fake `claude`, `gh` and Telegram server that drive `run` end to end against a bare repo
repos/               runner clones (gitignored)
state/               runner state per roadmap (gitignored)
logs/                preflight and run output (gitignored)
```

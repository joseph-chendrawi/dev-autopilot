# Autopilot — runner spec

Date: 2026-12-17. Status: stages 1 and 2 built (2026-12-17); this file carries the agreed behaviour, README.md the command details. Roadmap format: `templates/roadmap.md`. First roadmap: `roadmaps/socket.md`.

## Purpose
Automate the loop done by hand today: get a prompt for a roadmap step → run it in Claude Code → check the result → follow up until good → PR → merge → next step. The chat is still where the solution and roadmap are agreed; autopilot runs the roadmap afterwards.

## Layout

```
~/code/
  tumla_flutter/         # working copies, never touched by autopilot
  tumla_nest/
  dev-autopilot/         # its own GitHub repo
    automation.json
    .env                 # gitignored: Telegram token and chat id
    docs/SPEC.md         # this file
    src/                 # the runner (Node 22, TypeScript)
    prompts/             # implementer.md, verifier.md
    templates/roadmap.md
    roadmaps/<name>.md
    state/<name>.json    # runner state per roadmap
    reports/<name>.md
    repos/               # gitignored: the runner's own clones
      tumla_flutter/
      tumla_nest/
```

## Config: automation.json

```json
{
  "repos": {
    "nest":    { "url": "git@github.com:<owner>/tumla_nest.git",    "base": "dev-auto", "baseFrom": "dev-joseph",
                 "localFilesFrom": "~/code/tumla_nest",    "localFiles": ["functions/firebase.config.json"] },
    "flutter": { "url": "git@github.com:<owner>/tumla_flutter.git", "base": "dev-auto", "baseFrom": "dev-joseph",
                 "localFilesFrom": "~/code/tumla_flutter", "localFiles": ["config/app_config.json"] }
  },
  "maxFollowUps": 3,
  "merge": "squash",
  "checkGraceSeconds": 60,
  "checkTimeoutMinutes": 45,
  "sessionTimeoutMinutes": 60,
  "notify": "telegram"
}
```

Only things that stay the same across roadmaps live here. Per-step details live in the roadmap.
`localFiles` are gitignored files (test config) that `setup` copies into the clone from `localFilesFrom`; a file that git tracks or that is not gitignored in the clone is refused, and nothing not listed is copied. `sessionTimeoutMinutes` caps one Claude Code session.

## Commands

| Command | What it does |
|---|---|
| `setup [--create-base]` | Clone each repo into `repos/` if missing; with the flag, create `base` from `baseFrom` if the branch does not exist; copy `localFiles` into the clone. Dependencies are installed by the Verify and Preflight lines themselves |
| `preflight <roadmap>` | Run the roadmap's Preflight commands on the untouched base branch |
| `run <roadmap> [--only <step>] [--no-merge] [--no-review]` | Run every step that is ready; exit when only waiting or blocked steps remain. `--only` runs one step; `--no-merge` stops every step at the open PR; `--no-review` is stage 4 |
| `status <roadmap>` | Show each step's state and what is waiting on a human |
| `done <roadmap> <step>` | Mark a gated step finished, then continue the run |
| `retry <roadmap> <step>` | Clear a blocked step and try it again |

`run` is safe to call again at any time; it resumes from the state file. It runs inside `tmux` (or a service) so a dropped connection does not kill it.

## Step lifecycle

Steps run one at a time, in file order, skipping any whose `depends` are not finished. The roadmap is re-read on every loop, so steps can be added mid-run.

**auto**
1. Update the base branch in the runner's clone; create the step branch from it. A branch or `running` state left by a crashed run is discarded and the step starts again from a clean branch (`rounds` back to 0).
2. Implementer: fresh Claude Code session (headless, print mode, JSON output, permissions bypassed, prompt on stdin, cwd the clone root) with `prompts/implementer.md` + Context (all repos + the step's repo) + Goal, Prompt, Done when, Verify. It edits files only and ends with a note for the PR body. The runner keeps its session id.
3. Guard: the session must still be on the step branch with no new commits or changed refs, and sibling clones untouched; otherwise the runner undoes the git operations and the round fails. A round in which no file changed fails too.
4. Verify: run each Verify line separately with bash from the repo root, as preflight does; every line must exit 0.
5. Verifier: a second fresh session, restricted to read and search tools (`--restricted --tools Read,Grep,Glob --permission-mode dontAsk`), gets `prompts/verifier.md` with Goal, Done when, each Verify command with its output and the full diff against base (untracked files included), and returns `{ pass, reasons, followUp }` (enforced with `--json-schema`, parsed from the result text as a fallback). It judges evidence, not the implementer's summary. If the working tree changed while it ran, that is a runner error.
6. On fail (3, 4 or 5): resume the same implementer session with `prompts/follow-up.md` carrying the failing output or `followUp`; repeat from 3. At most `maxFollowUps` follow-ups; then the step is `blocked` with a one-line reason, its work kept as a `wip:` commit on the local branch (never pushed), and the run continues with other ready steps.
7. On pass: the runner commits everything as `<branch type>: <step title> (<roadmap> <id>)`, pushes the branch and opens a PR into base with `gh`. Body: the implementer's final note + a verify summary. State `pr-open`.
8. Merge: wait `checkGraceSeconds`, then read the PR's checks. None reported → merge with the configured method, delete the branch, tag the merge commit `auto/<roadmap>/<step>`, push the tag, fast-forward base in the clone, state `merged`. Checks found (stage 3) → wait for them (up to `checkTimeoutMinutes`); green → merge; red → feed the failure log back as a follow-up (counts against the cap). Until stage 3 the step is left `pr-open` with a reason.

On every loop a `pr-open` step is looked up on GitHub: merged there → tagged and `merged`; closed without merge → `blocked`.

Logs per step and round under `logs/<roadmap>/<step>/round-<n>/`: prompts sent, the exact command lines, raw JSON from both sessions, Verify output, the verdict and the follow-up text.

**review** — same as auto through step 7, then stop with the PR open and notify. A later `run` sees the PR is merged, tags it, and continues. With `--no-review` it is treated as auto and an entry is written to the report.

**gated** — nothing runs. State becomes `waiting`, a notification is sent, and the step is finished by `done`.

## State
`state/<roadmap>.json`, one entry per step: `pending | running | pr-open | waiting | merged | done | blocked`, plus branch, PR number and URL, merge commit, tag, rounds used (implementer sessions in the current attempt), the implementer session id, timestamps, and a reason (why blocked, why the last run stopped, why a PR was left open). The runner never edits the roadmap file. The roadmap is re-read and the state saved after every phase.

## Failure policy
- Step still failing after `maxFollowUps`: mark `blocked`, notify, continue with steps that do not depend on it.
- Claude Code itself failing (not logged in, usage limit, crash, no JSON result, timeout after `sessionTimeoutMinutes`): not a round. The step goes back to `pending` with the reason and the run stops with a clear message; the next `run` starts the step again from a clean branch. Waiting out a usage limit and resuming automatically is a later stage.
- Runner error (verifier answered without JSON twice, working tree changed during the verifier, merge did not take): same as a Claude Code failure.
- Check timeout: treated like a red check.

## Notifications (Telegram)
One short message with a link, sent with a single HTTPS call to the bot API. `.env` holds `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.
- Gate waiting: step, what to do, link to the roadmap step.
- Review waiting: PR link (or the report entry under `--no-review`).
- Stuck: blocked step, or usage limit pause.
- Run finished: nothing left to do without a human.

## Report (`reports/<roadmap>.md`)
One entry per merged step: PR link, what changed, verify result, rounds used. For a review step merged under `--no-review`, also the judgment calls made and how to undo it (revert that PR). The next gate that deploys such a step reminds the reader to check its entry.

## Safety
- The runner pushes only step branches and merges only into `base`. It never touches `baseFrom` after setup; moving `dev-auto` into `dev-joseph` is done by hand.
- It never deploys. Deploys, live config, data seeding and device tests are gated steps done by a human, from a named tag.
- Runner clones are fresh, so gitignored secrets (`.env`, service account keys, `app_config.json`) are absent. If tests need any, `setup` copies in test-only versions.
- Claude Code runs with permissions bypassed and as the same Linux user (decided 2026-12-17). To limit what a session can reach, the runner starts it with credentials hidden from its environment (verified 2026-12-17 with a real `claude -p` call): `CLOUDSDK_CONFIG`, `XDG_CONFIG_HOME` and `DOCKER_CONFIG` point at empty folders, so gcloud, gh (and the git credential helper that uses it), firebase-tools and docker find no login; `GOOGLE_APPLICATION_CREDENTIALS`, `FIREBASE_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` and `CLAUDE_CODE_MESSAGING_TOKEN` are removed; `--strict-mcp-config` keeps the user's MCP servers out. The runner itself, not the session, does the push and the PR. The verifier session has only read and search tools.
- The runner's guard catches a session that commits, switches branch, changes refs or modifies the sibling clone, undoes it and fails the round.

## Decisions (2026-12-17)
- Tool name `autopilot`, repo and folder `dev-autopilot` (matches `dev-setup`); runner clones in `dev-autopilot/repos/`; setup clones and creates `dev-auto`.
- Three step modes: auto, review, gated. `--no-review` merges review steps and reports them.
- No CI on a repo → merge after local verify. CI is detected per PR, so adding CI later needs no config change.
- Every merge is tagged; gates deploy from tags.
- Gates wait as state, not as a running process.
- Blocked steps do not stop the run.
- Notifications by Telegram. Two-way control (reply "done 0c") is a later idea.
- Written in Node with TypeScript.

## To check before the first run
- ~~Exact Claude Code headless flags (print mode, JSON output, session resume, permission mode) against the current docs.~~ Confirmed with `claude --help` (2.1.351) and one real call; see README. The verifier's flag set (`--restricted --tools --json-schema`) is taken from `--help` and has not yet run for real: watch the first verifier call.
- Preflight passes on `dev-auto` in fresh clones.
- `npm run lint` in `tumla_nest/functions` does not use `--fix`.
- Flutter is invoked as `fvm flutter` on the VPS.
- The GitHub token on the VPS has the `workflow` scope, needed once a roadmap adds CI.
- ~~Whether `gcloud` or `firebase` is logged in for the Linux user, and how to hide that from sessions.~~ Both are logged in (`~/.config/gcloud`, `~/.config/configstore/firebase-tools.json`); hidden as described under Safety.

## Build order
1. `setup`, `preflight`, state file, `status`. Done 2026-12-17.
2. `run` for auto steps without CI: implementer, verify, verifier, PR, merge, tag. Done 2026-12-17 (review steps stop at the PR; gated steps become `waiting`; `--only`, `--no-merge`).
3. Checks handling, review mode, `done`, `retry`.
4. Telegram, report, `--no-review`.
First trial: step 0a of the socket roadmap only.

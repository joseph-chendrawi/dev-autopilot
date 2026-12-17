# Autopilot — runner spec

Date: 2026-12-17. Status: design agreed, not built. Roadmap format: `templates/roadmap.md`. First roadmap: `roadmaps/socket.md`.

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
    "nest":    { "url": "git@github.com:<owner>/tumla_nest.git",    "base": "dev-auto", "baseFrom": "dev-joseph" },
    "flutter": { "url": "git@github.com:<owner>/tumla_flutter.git", "base": "dev-auto", "baseFrom": "dev-joseph" }
  },
  "maxFollowUps": 3,
  "merge": "squash",
  "checkGraceSeconds": 60,
  "checkTimeoutMinutes": 45,
  "notify": "telegram"
}
```

Only things that stay the same across roadmaps live here. Per-step details live in the roadmap.

## Commands

| Command | What it does |
|---|---|
| `setup` | Clone each repo into `repos/` if missing; create `base` from `baseFrom` if the branch does not exist; install dependencies |
| `preflight <roadmap>` | Run the roadmap's Preflight commands on the untouched base branch |
| `run <roadmap> [--no-review]` | Run every step that is ready; exit when only waiting or blocked steps remain |
| `status <roadmap>` | Show each step's state and what is waiting on a human |
| `done <roadmap> <step>` | Mark a gated step finished, then continue the run |
| `retry <roadmap> <step>` | Clear a blocked step and try it again |

`run` is safe to call again at any time; it resumes from the state file. It runs inside `tmux` (or a service) so a dropped connection does not kill it.

## Step lifecycle

Steps run one at a time, in file order, skipping any whose `depends` are not finished. The roadmap is re-read on every loop, so steps can be added mid-run.

**auto**
1. Update the base branch in the runner's clone; create the step branch from it.
2. Implementer: fresh Claude Code session (headless, permissions bypassed) with Context (all repos + the step's repo) + Prompt. It edits files only.
3. Verify: run each Verify line separately from the repo root; every line must exit 0.
4. Verifier: a second fresh session gets the step (Goal, Done when), the diff and the Verify output, and returns `{ pass, reasons, followUp }`. It judges evidence, not the implementer's summary.
5. On fail (3 or 4): send `followUp` (or the failing output) to the same implementer session; repeat from 3, up to `maxFollowUps`.
6. On pass: the runner commits, pushes, and opens a PR into the base branch. The implementer's final note is the PR body.
7. Merge: wait `checkGraceSeconds`, then read the PR's checks. None reported → merge. Checks found → wait for them (up to `checkTimeoutMinutes`); green → merge; red → feed the failure log back as a follow-up (counts against the cap).
8. Tag the merge `auto/<roadmap>/<step>` and push the tag; delete the step branch.

**review** — same as auto through step 6, then stop with the PR open and notify. A later `run` sees the PR is merged, tags it, and continues. With `--no-review` it is treated as auto and an entry is written to the report.

**gated** — nothing runs. State becomes `waiting`, a notification is sent, and the step is finished by `done`.

## State
`state/<roadmap>.json`, one entry per step: `pending | running | pr-open | waiting | merged | done | blocked`, plus branch, PR number, merge commit, rounds used, timestamps. The runner never edits the roadmap file.

## Failure policy
- Step still failing after `maxFollowUps`: mark `blocked`, notify, continue with steps that do not depend on it.
- Claude usage limit hit: not a failure. Notify once, wait, resume the same step.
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
- Claude Code runs with permissions bypassed and as the same Linux user (decided 2026-12-17). To limit what a session can reach, the runner starts it with cloud credentials hidden from its environment where that is possible; the runner itself, not the session, does the push and the PR. To verify when building.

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
- Exact Claude Code headless flags (print mode, JSON output, session resume, permission mode) against the current docs.
- Preflight passes on `dev-auto` in fresh clones.
- `npm run lint` in `tumla_nest/functions` does not use `--fix`.
- Flutter is invoked as `fvm flutter` on the VPS.
- The GitHub token on the VPS has the `workflow` scope, needed once a roadmap adds CI.
- Whether `gcloud` or `firebase` is logged in for the Linux user, and how to hide that from sessions.

## Build order
1. `setup`, `preflight`, state file, `status`.
2. `run` for auto steps without CI: implementer, verify, verifier, PR, merge, tag.
3. Checks handling, review mode, `done`, `retry`.
4. Telegram, report, `--no-review`.
First trial: step 0a of the socket roadmap only.

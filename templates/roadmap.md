# Roadmap template (for autopilot)

Version: 2026-12-17 (v2). Runner design: `docs/SPEC.md`. Worked example: `roadmaps/socket.md`. The copy in the Tumla project on claude.ai (`claude/roadmap-template.md`) is the one chats read; keep the two the same.

## How to create a new roadmap

1. In a chat in the Tumla project, discuss the problem until the solution and the order of work are agreed.
2. Send this prompt in that chat:

```text
Turn the plan we agreed into a roadmap for autopilot. Follow claude/roadmap-template.md in this project exactly: its writing rules, its template, and the standing Context for the Tumla repos (copy it as is, then add the facts for this roadmap). Save it as claude/<name>-roadmap.md. Then go through the pre-launch checklist in the template and report each item as pass or fail, and list anything from our plan that did not fit the template.
```

3. Fix whatever the checklist reports, then copy the roadmap into `dev-autopilot/roadmaps/<name>.md`. The file name is the roadmap name used in tags and commands.

## How the runner reads a roadmap

- Steps run one at a time in file order, skipping any step whose `depends` are not finished. A waiting step blocks only the steps that depend on it.
- `auto`: fresh Claude Code session with Context (All repos + the step's repo) + Prompt → Verify commands → a second session judges the diff against Done when → follow-up prompts on failure (capped) → PR into the base branch → merge.
- `review`: the same, but the PR waits for a human merge (unless the run uses `--no-review`, which merges and writes a report entry).
- `gated`: nothing runs. A human does the Gate and marks it done.
- Merge rule: if the PR shows GitHub checks, wait for green; if none appear, merge.
- Every merge is tagged `auto/<roadmap>/<step id>`.
- Verify and Preflight: each line is run separately from the root of the step's repo; every line must exit 0.
- The runner keeps state itself and never edits the roadmap. The roadmap is re-read on every loop, so steps can be added mid-run.
- The session only edits files. The runner commits, pushes and opens the PR, using the session's closing note as the PR body.

## Writing rules

**Steps**
- One step = one repo = one PR. A cross-repo change is two steps linked by `depends`.
- Ids: number for the phase, letter for the step (`2a`, `2b`). Ids are never reused or renumbered once a run has started; add new ones (`3c`).
- Keep steps small enough that a failed verify is cheap to redo.
- Order steps in the file so that everything a gate deploys comes before any later code the gate should not include.

**Modes**
- Split code from ops. Anything that deploys, changes live config, seeds data, touches a cloud account or needs a device is its own `gated` step.
- Use `review` when the step asks Claude to make a judgment a human should see before merge (privacy, what data is exposed, what is deleted), or when it removes a rollback path.
- A destructive step depends on the gate that proves it is safe, not only on the code it builds on.

**Prompt**
- Self-contained: the session knows nothing of the chat or of earlier steps beyond what is merged. Name files and behaviour precisely.
- Refer to the other repo as a sibling folder (`../tumla_flutter`, `../tumla_nest`). Never use `~/code/...` paths; those are the human's working copies on another branch.
- Say what tests to add. Every code step proves its own Done when with tests.

**Done when and Verify**
- Done when: what a reader of the diff can check. No "works correctly".
- Verify: commands only, using scripts that exist in the repo. Write `TODO` if unsure a script exists.
- Avoid greps that a correct implementation could trip. Leave judgment to the verifier session.
- Prompt and Verify must not contradict each other.

**Gates**
- A short checklist of actions, then the evidence that shows it is done.
- Every gate that deploys names the tag to deploy from (`auto/<roadmap>/<step id>`), never the head of the base branch.
- If the gate deploys a `review` step, its first item is to read that step's report entry.

**Context**
- Standing rules for the Tumla repos are below; copy them unchanged. Add only facts this roadmap needs (file map, current behaviour, names of things) under the repo they belong to.
- No status fields anywhere.

## Pre-launch checklist

- [ ] Every step has exactly one repo and one mode; every `depends` id exists.
- [ ] No destructive or rollback-removing step can run before the gate that proves it safe.
- [ ] Every deploying gate names a tag, and that tag's step comes before any code the gate should not ship.
- [ ] Steps that need a human judgment are `review`.
- [ ] For each step, Prompt and Verify were read side by side and agree.
- [ ] Verify uses only commands that exist; no leftover `TODO`.
- [ ] If a step changes how clients connect or authenticate, every tool, test client and later gate in the roadmap still works after that change.
- [ ] No `~/code/...` paths in any Prompt.
- [ ] Preflight commands are present for every repo the roadmap touches.
- [ ] The step count stated in the summary matches the file.

## Template

# <Title>

Date: <YYYY-MM-DD>

## Why
<3–5 bullets: what is wrong today and what this roadmap changes>

## Context

### All repos
You work in one repo. The other is a sibling folder (`../tumla_nest` or `../tumla_flutter`) that you may read for reference and must never modify. Base branch: `dev-auto`.

- Never create or commit secrets or gitignored config, including `.claude/settings.local.json`. Each repo's list is under its heading.
- Never deploy, never run `gcloud`, `firebase deploy`, `docker push`, never touch Cloud Run config, Firebase console state or any `tumla-prod` resource. Code and tests only. Ops is done by a human in gated steps.
- No new runtime dependencies unless the prompt names them. Dev dependencies for tests are fine; say so in the PR note.
- Logging: never log tokens, API keys, passwords, full user documents or full trip documents. Log ids and reasons.
- Every step adds or updates tests that prove its Done-when criteria. Existing tests stay green.
- Docs ship in the same change whenever behaviour, config, env vars or setup change.
- Keep today's behaviour unless the prompt says otherwise. Do not refactor beyond the step.
- The runner commits, pushes and opens the PR; you only edit files. Finish with a note for the PR body: what changed, how it was verified, anything not verified.

### nest
App code is in `functions/`. Tests are `functions/src/**/*.spec.ts`, run with `npx jest src` (`npm test` runs out of memory, never use it). Read `CLAUDE.md` and `BACKLOG.md` first. Docs to keep current: `README.md`, `BACKLOG.md`.

Gitignored, never create or commit: `functions/.env`, `functions/tumla-dev-service-account-key.json`, `functions/firebase.config.json`, `functions/web-client-oauth-credentials.json`, any `service-account.json`.

<Facts for this roadmap: files involved, current behaviour>

### flutter
Run Flutter as `fvm flutter`. Read `CLAUDE.md`, `docs/BACKLOG.md` and `docs/MIGRATION_NOTES.md` first. Docs to keep current: `docs/*.md`.

Gitignored, never create or commit: `config/app_config.json`, `android/key.properties`, `*.jks`.

- Never hand-edit generated files (`*.g.dart`, `*.freezed.dart`, `*.gr.dart`, `injection.config.dart`); run `build_runner` instead.
- Check `kIsWeb` before any `Platform.isX`.

<Facts for this roadmap: files involved, current behaviour>

## Preflight
Run once on untouched `dev-auto` before the first step. Every line must exit 0, otherwise fix the base branch first. Keep only the repos this roadmap touches.

**nest**
```bash
cd functions && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npm run lint && npx jest src --silent
```

**flutter**
```bash
fvm flutter pub get >/dev/null && fvm flutter analyze --no-fatal-infos && fvm flutter test
```

## Steps

### <id> — <Step title>

```yaml
repo: nest            # nest | flutter (key in automation.json)
branch: <type>/<name> # fix/ feat/ chore/ docs/ ; none for gated steps
mode: auto            # auto | review | gated
depends: []
```

**Goal:** <one or two lines>

**Prompt**
<What Claude Code is told>

**Done when**
- <checkable from the diff>

**Verify**
```bash
<commands>
```

### <id> — <Gated step title>

```yaml
repo: nest
branch: none
mode: gated
depends: [<ids>]
```

**Goal:** <what is true on the live system afterwards>

**Gate**
- [ ] <Action, naming the tag to deploy from>
- [ ] <Action>

Evidence:
- <What shows it is done>

## Decisions
<Choices made on purpose, so nobody reopens them mid-run>

## Later
<Out of scope for this roadmap>

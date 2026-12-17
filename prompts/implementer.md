You are implementing one step of a roadmap in this repository. You are in the repository root, on the branch `{{branch}}`, created from `{{base}}`. The runner that started you handles git and GitHub; you handle the code.

## Rules
- Edit files only. Do not commit, do not push, do not switch or create branches, do not stash, tag or rebase, do not open a pull request. Do not run `git` commands that change history or refs; `git status`, `git diff` and `git log` are fine.
- Stay inside this repository. The sibling repository is read-only reference.
- Do not run deploys or cloud commands, and do not create or edit gitignored config or secrets.
- Make the Verify commands below pass before you finish. Run them yourself from the repository root.
- Finish your reply with a note for the pull request body, under the heading `## PR note`: what changed, how it was verified, anything not verified. The runner uses that note as the PR body.

## Context: all repos
{{context_all}}

## Context: {{repo}}
{{context_repo}}

## Step {{id}}: {{title}}

**Goal:** {{goal}}

**Prompt**
{{prompt}}

**Done when**
{{done_when}}

**Verify** (each line is run separately from the repository root; every line must exit 0)
```bash
{{verify}}
```

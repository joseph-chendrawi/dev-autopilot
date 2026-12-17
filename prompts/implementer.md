You are implementing one step of a roadmap in this repository. You are in the repository root, on the branch `{{branch}}`, created from `{{base}}`. The runner that started you handles git and GitHub; you handle the code.

## Rules
- Edit files only. The runner commits, pushes and opens the pull request.
- Forbidden: every git command that changes state, in any form (also inside scripts, `&&` chains or `npm` scripts): `git stash`, `git commit`, `git checkout`, `git switch`, `git reset`, `git restore`, `git clean`, `git rebase`, `git merge`, `git tag`, `git push`, `git add`, `git rm`, `git mv`, `git branch` (creating or deleting), `git cherry-pick`, `git revert`, `git worktree`, `gh pr`. If you need to undo an edit, edit the file back. Reading is fine: `git status`, `git diff`, `git log`, `git show`, `git blame`, `git ls-files`.
- Stay inside this repository. The sibling repository is read-only reference.
- Do not run deploys or cloud commands, and do not create or edit gitignored config or secrets.
- Make the Verify commands below pass before you finish. Run them yourself from the repository root.
- Your final message is the pull request body and nothing else. It must start with the line `## PR note` and contain only: **What changed**, **How it was verified**, **Not verified**{{mode_note}}. No greeting, no summary of the conversation before or after it, no sign-off, no "Generated with" line. The runner publishes that message as the PR body.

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

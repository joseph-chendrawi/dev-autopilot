The step is not finished yet. The runner checked your work; this is what failed:

{{failure}}

Fix it in this working tree. The same rules apply: edit files only; every git command that changes state is forbidden (`stash`, `commit`, `checkout`, `switch`, `reset`, `restore`, `clean`, `rebase`, `merge`, `tag`, `push`, `add`, `branch`); `git status`, `git diff`, `git log` and `git show` are fine; no pull request. Run the Verify commands again from the repository root before you finish.

Your final message is the pull request body and nothing else: start with the line `## PR note` and cover the whole step (**What changed**, **How it was verified**, **Not verified**{{mode_note}}). No summary of the conversation, no sign-off, no "Generated with" line.

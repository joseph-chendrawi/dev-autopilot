The step is not finished yet. The runner ran the Verify commands and a separate verifier read your diff; this is what failed:

{{failure}}

Fix it in this working tree. The same rules apply: edit files only, no git commands that change history or refs, no pull request. Run the Verify commands again from the repository root before you finish, and finish with an updated `## PR note` covering the whole step (what changed, how it was verified, anything not verified).

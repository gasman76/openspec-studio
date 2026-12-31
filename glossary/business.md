| Term | Definition | Use When | Avoid |
| --- | --- | --- | --- |
| Base branch | The branch a change lands on: origin's default branch, otherwise `main` or `master`. | Talking about where proposals are committed, merges land and Archive runs. | "main" as a generic name when the repo's default branch may differ. |
| Build in worktree | The action that creates a worktree for a ready change and runs its Build there. | Naming the button or the step in the workflow. | "Apply in worktree", "Run on worktree branch". |
| Main tab | The agent panel tab whose session works in the repo's main checkout. | Pointing to where drafting, review and Archive happen. | "Default chat", "repo tab". |
| Worktree tab | An agent panel tab whose session works in one change's worktree. | Pointing to where a change's Build and Verify happen. | "Second chat panel", "worktree chat". |
| Ready to merge | The worktree tab's state after a Verify turn finishes there, waiting for the user to merge the branch. | Describing what the change needs next after Verify in a worktree. | "Done", "verified" (Studio does not judge whether Verify passed). |
| Remove worktree | The action that removes a change's worktree without force, optionally deleting its merged branch. | Naming the cleanup step after a merge or when abandoning a build. | "Delete worktree", "discard". |

| Term | Definition | Use When | Avoid |
| --- | --- | --- | --- |
| Checkout id | The absolute real path of a checkout (the main checkout or a worktree), used as the key for agent sessions, transcripts, watchers and API calls. | Explaining how a worktree tab's session, events and requests are addressed. | "repo id" when a worktree may be meant; "session key". |
| Worktree | A git worktree at `<repo>/.worktrees/<change>` on branch `change/<change>`, created by Studio to build one change. | Referring to the separate checkout a change builds in. | "Worktree branch" (a worktree has a branch; it is not one), "clone". |

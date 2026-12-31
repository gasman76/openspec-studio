# Glossary Reference

| Term | Source Glossary | Context |
| --- | --- | --- |
| Checkout id | `glossary/technical.md` | D1: a worktree is addressed by its path, the same kind of id as a repo; how tabs, sessions and events are keyed. |
| Worktree | `glossary/technical.md` | The checkout a change is built in; registry (D2), creation (D3), removal (D7). |
| Base branch | `glossary/business.md` | Precondition for Build in worktree, the merge-detection target (D6) and the archive guard (D8). |
| Build in worktree | `glossary/business.md` | D3: the server action that creates the worktree and hands off to apply. |
| Main tab | `glossary/business.md` | Where creation, removal and archive are logged, and where Archive runs. |
| Worktree tab | `glossary/business.md` | D4/D5: one tab per checkout id, with its status dot. |
| Ready to merge | `glossary/business.md` | D4: derived from `verified_at`. |
| Remove worktree | `glossary/business.md` | D7: stop, remove without force, then clean up. |

---
name: monacodiff
description: Open a diff when the user asks to see changes in monacodiff, including short requests like “show me monacodiff” in any language. Infer the target from the conversation. Do not trigger for questions about monacodiff itself.
---

# Show the relevant diff

Use the explicit target first, then the latest task and its actual worktree. Prefer recent edits over an older PR mention, and a PR under review over unrelated local changes. After a commit, show that commit, not the whole branch. Ask only if materially different targets remain equally likely.

## Choose one command

- Local edits, commits or branch: run `monacodiff` in the relevant worktree. Use `--base <ref>` for a specified branch base. Never switch branches or modify the index to prepare a view.
- GitHub PR: run `monacodiff <pr-url>`. Resolve a number with `gh pr view <number> --json url --jq .url` in the relevant repository.
- Two files or two directories being compared: run `monacodiff <old-path> <new-path>` with quoted absolute paths. Two files edited in one task are not a comparison pair. Git refs are not paths.

Without a clear target, use the current repository. Check `git status --short` and prefer uncommitted changes, then branch changes, then HEAD. If the requested changes are absent, say so rather than substituting an unrelated diff.

## Open and share

Start the command as a long-lived background service. Let monacodiff open the browser unless a direct link is needed or the user wants only a URL. In those cases add `--no-open`. The printed loopback URL is the startup signal. Leave the server running.

**Launch only.** Unless the user explicitly asks for browser verification, never use agent-browser, DevTools MCP, or other browser automation to check tabs, inspect the page, or confirm it opened. Only fetch `/api/state` when needed to resolve the selection, using a plain HTTP request.

The default local view selects uncommitted changes (including staged and untracked files), otherwise the branch when `base` is set, otherwise HEAD. PR and path comparisons open their full diff.

For a specific selection, append a fragment to the printed URL using full SHAs from `/api/state` (`commits` is newest first):

- One commit: `#sel=SHA..SHA`.
- Inclusive range: `#sel=OLDEST..NEWEST`. For the whole committed branch with local edits, use the last and first entries when `base` is set. Do not include the base commit.
- Uncommitted only: `#sel=WORKTREE..WORKTREE`.
- One file: `#file=PATH` or append `&file=PATH` to `sel`. URL-encode the repository-relative path. This focuses the file without filtering out other changes.

Never link to missing rows: the viewer falls back to its default. Increase `--max-commits` if history is truncated. If the target is still unavailable, explain the limitation.

For a direct link, pass the complete URL once to the configured or system URL opener unless the user wants only the link. Report any startup or opener errors. Otherwise reply with the chosen scope and clickable URL, then stop.

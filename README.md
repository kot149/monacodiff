# monacodiff

Browse git diffs in the browser with the Monaco diff editor. The commit list shows uncommitted changes, then the commits of the current branch since its base branch (or recent history when there is no branch diff). The base branch is that of the branch's open pull request when `gh` finds one, otherwise it is detected from local and `origin` branches.

![monacodiff screenshot](docs/screenshot.png)

## Setup

```sh
bun install
bun run build
bun link              # puts `monacodiff` on PATH
```

## Usage

```sh
monacodiff [dir] [--base <ref>] [--port <n>] [--max-commits <n>] [--no-open]
monacodiff <pull request URL> [dir] [--port <n>] [--no-open]
monacodiff <left> <right> [--port <n>] [--no-open]
```

Run it inside a repository; it starts a local server on 127.0.0.1 and opens the browser. Stop it with Ctrl-C.

With a GitHub pull request URL, it shows the commits and changes of that PR (`base...head`, like "Files changed"). This needs an authenticated `gh`. The PR is fetched into `refs/monacodiff/pr/<repository hash>/<n>/*` of the first of these: `dir` (default: `.`) when it is a clone of the PR's repository, a local clone remembered in the settings, or a blob-less bare clone under `~/.cache/monacodiff`. Running monacodiff in a clone, in either mode, remembers it for its remotes. The refresh button (`r`) fetches the PR again.

With two files or two directories, it shows the differences from `left` to `right` like `git diff --no-index`, without the commits pane. They need not be in a repository; `.git` directories are skipped.

View settings (theme, toggles, pane sizes) and remembered clones are stored in `~/.config/monacodiff/settings.json` (`$XDG_CONFIG_HOME` is respected).

- Explorer pane: every file at the end of the selection (the working tree or the newest selected commit), with changed files marked. Opening a file shows its diff, or its content when the selection does not change it.
- Commits pane: click a row to show its diff, Shift+click (or Shift+↑/↓) to select a contiguous range. The diff runs from the parent of the oldest selected commit to the newest one, or to the working tree when "Uncommitted changes" is in the range. Clicking "Branch changes" selects the whole branch (`base...HEAD`).
- Changes pane: changed files of the selection as a directory tree, with a filter box. A submodule's changes are grouped into "Committed in submodule" and "Uncommitted"; an untracked nested repository shows its uncommitted changes. Both are listed under the repository's directory.
- Each pane collapses by clicking its title; the lowest open pane takes the remaining height.
- Keys: `n` / `p` next/previous file, `F7` / `Shift+F7` next/previous change, `r` refresh, `/` filter. The view also refreshes when the window regains focus.

### Open in Orca's built-in browser

In an [Orca](https://github.com/stablyai/orca) terminal, this opens the page in a new tab of Orca's built-in browser instead of the default browser:

```sh
monacodiff --no-open | while IFS= read -r l; do printf '%s\n' "$l"; case $l in *http://127.0.0.1:*) orca tab create --url "${l##* }" >/dev/null;; esac; done
```

On Linux or WSL, this zsh variant uses `setsid` to keep the server running after it focuses the browser tab and closes the terminal tab. Closing the browser tab stops the server. It requires `setsid` (util-linux) and `jq`:

```zsh
setsid -f zsh -fc 'l=$(mktemp) || exit 1; monacodiff --no-open >$l 2>&1 & p=$!; until u=$(grep -o "http://127\.0\.0\.1:[0-9]*/" $l); do kill -0 $p 2>/dev/null || { cat $l; rm -f $l; exit 1; }; sleep 0.1; done; rm -f $l; g=$(orca tab create --url "$u" --focus --json | jq -er .result.browserPageId) || { kill $p; exit 1; }; exec >/dev/null 2>&1; orca terminal close --terminal "$ORCA_TERMINAL_HANDLE" --tab; while [[ $(orca tab list --json) == *$g* ]]; do sleep 2; done; kill $p' </dev/null
```

## Development

```sh
bun run dev:api   # API server on port 5199 for the repository in the current directory
bun run dev       # Vite dev server, proxies /api to port 5199
```

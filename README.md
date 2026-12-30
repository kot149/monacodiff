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
monacodiff [dir] [--base <ref>] [--port <n>] [--max-commits <n>] [--browser <cmd> | --no-open]
monacodiff <pull request URL> [dir] [--port <n>] [--browser <cmd> | --no-open]
monacodiff <left> <right> [--port <n>] [--browser <cmd> | --no-open]
```

Run it inside a repository; it starts a local server on 127.0.0.1 and opens the browser. Stop it with Ctrl-C.

With a GitHub pull request URL, it shows the commits and changes of that PR (`base...head`, like "Files changed"). This needs an authenticated `gh`. The PR is fetched into `refs/monacodiff/pr/<repository hash>/<n>/*` of the first of these: `dir` (default: `.`) when it is a clone of the PR's repository, a local clone remembered in the settings, or a blob-less bare clone under `~/.cache/monacodiff`. Running monacodiff in a clone, in either mode, remembers it for its remotes. The refresh button (`r`) fetches the PR again.

With two files or two directories, it shows the differences from `left` to `right` like `git diff --no-index`, without the commits pane. They need not be in a repository; `.git` directories are skipped.

View settings (theme, toggles, pane sizes) and remembered clones are stored in `~/.config/monacodiff/settings.json` (`$XDG_CONFIG_HOME` is respected).

- Explorer pane: every file at the end of the selection (the working tree or the newest selected commit), with changed files marked. Opening a file shows its diff, or its content when the selection does not change it.
- Commits pane: click a row to show its diff, Shift+click (or Shift+↑/↓) to select a contiguous range. The diff runs from the parent of the oldest selected commit to the newest one, or to the working tree when "Uncommitted changes" is in the range. Clicking "Branch changes" selects the whole branch (`base...HEAD`).
- Changes pane: changed files of the selection as a directory tree, with a filter box. **Hide tests** excludes test files (such as `*.test.ts`, `*.spec.ts`, `*_test.go`, and `test_*.py`) and files under `test/`, `tests/`, or `__tests__/` from the list, file and line totals, and `n` / `p` navigation. A submodule's changes are grouped into "Committed in submodule" and "Uncommitted"; an untracked nested repository shows its uncommitted changes. Both are listed under the repository's directory.
- Each pane collapses by clicking its title; the lowest open pane takes the remaining height.
- Keys: `n` / `p` next/previous file, `F7` / `Shift+F7` next/previous change, `r` refresh, `/` filter. The view also refreshes when the window regains focus.

### Choose a browser

Use `--browser` to run a shell command instead of opening the default browser. monacodiff appends the local URL as the last argument. Use `--no-open` instead to start the server without opening a browser.

```sh
monacodiff --browser 'google-chrome --incognito'
```

Set `MONACODIFF_BROWSER` to choose a default command. `--browser` overrides it, and `--no-open` skips it.

```sh
export MONACODIFF_BROWSER='google-chrome --incognito'
```

In an Orca terminal, open and focus a tab in Orca's built-in browser:

```sh
monacodiff --browser 'orca tab create --focus --url'
```

## Development

```sh
bun run dev:api   # API server on port 5199 for the repository in the current directory
bun run dev       # Vite dev server, proxies /api to port 5199
```

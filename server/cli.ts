import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { GitError, Repo } from './git.ts';
import { openPr, parsePrUrl, rememberClone } from './pr.ts';
import { createAppServer } from './server.ts';

const USAGE = `Usage: monacodiff [dir] [options]
       monacodiff <pull request URL> [dir] [options]

Show git diffs of the repository containing <dir> (default: .) in the browser.
With a pull request URL, show the commits and changes of that pull request (needs \`gh\`).
The PR is fetched into <dir> when it is a clone of the PR's repository, otherwise into a cache clone.

Options:
  -p, --port <n>         Port to listen on (default: random free port)
  -b, --base <ref>       Base ref for branch changes (default: the open PR's base, else auto-detected)
  -n, --max-commits <n>  Number of commits to list (default: 200)
      --no-open          Do not open the browser
      --api-only         Serve only /api (for the Vite dev server)
  -h, --help             Show this help`;

function openBrowser(url: string) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(cmd, [url], { stdio: 'ignore', detached: true })
    .on('error', () => {})
    .unref();
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    allowNegative: true,
    options: {
      port: { type: 'string', short: 'p' },
      base: { type: 'string', short: 'b' },
      'max-commits': { type: 'string', short: 'n', default: '200' },
      open: { type: 'boolean', default: true },
      'api-only': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }

  const prRef = positionals.map(parsePrUrl).find((r) => r !== null) ?? null;
  const dir = positionals.find((p) => !parsePrUrl(p)) ?? process.cwd();
  const { repo, pr } = prRef ? await openPr(prRef, dir) : { repo: await Repo.open(dir), pr: undefined };
  if (!prRef) await rememberClone(repo).catch(() => {});
  const staticDir = fileURLToPath(new URL('../dist', import.meta.url));
  if (!values['api-only'] && !existsSync(staticDir)) {
    console.error(`monacodiff: ${staticDir} not found. Run \`bun run build\` first.`);
    process.exit(1);
  }

  const server = createAppServer({
    repo,
    staticDir: values['api-only'] ? null : staticDir,
    base: values.base,
    pr,
    maxCommits: Number(values['max-commits']) || 200,
  });
  server.listen(Number(values.port ?? 0), '127.0.0.1', () => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : values.port;
    const url = `http://127.0.0.1:${port}/`;
    console.log(`monacodiff: ${repo.root}\n  ${url}\n  Ctrl-C to stop`);
    if (!values['api-only'] && values.open) openBrowser(url);
  });
}

main().catch((err) => {
  console.error(`monacodiff: ${err instanceof GitError ? err.message : err}`);
  process.exit(1);
});

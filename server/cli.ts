import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { PathCompare } from './compare.ts';
import { GitError, Repo } from './git.ts';
import { openPr, parsePrUrl, rememberClone, type PrSession } from './pr.ts';
import { createAppServer } from './server.ts';

const USAGE = `Usage: monacodiff [dir] [options]
       monacodiff <pull request URL> [dir] [options]
       monacodiff <left> <right> [options]

Show git diffs of the repository containing <dir> (default: .) in the browser.
With a pull request URL, show the commits and changes of that pull request (needs \`gh\`).
PR fetch order: matching clone in <dir>, remembered matching clone, then a cache clone.
With two files or two directories, show the differences from <left> to <right>, like \`git diff --no-index\`.

Options:
  -p, --port <n>         Port to listen on (default: random free port)
  -b, --base <ref>       Base ref for branch changes (default: the open PR's base, else auto-detected)
  -n, --max-commits <n>  Number of commits to list (default: 200)
      --browser <cmd>    Run a shell command with the URL as its last argument
                         (overrides MONACODIFF_BROWSER)
      --no-open          Do not open the browser
      --api-only         Serve only /api (for the Vite dev server)
  -h, --help             Show this help`;

function openBrowser(url: string, browser?: string) {
  if (browser) {
    // The URL contains only the fixed loopback address and the numeric port.
    spawn(`${browser} ${url}`, { shell: true, stdio: ['ignore', 'inherit', 'inherit'] })
      .on('error', (err) => console.error(`monacodiff: ${err.message}`))
      .unref();
    return;
  }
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
      browser: { type: 'string' },
      'api-only': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }

  const shouldOpen = values.open && !values['api-only'];
  if (values.browser !== undefined && !shouldOpen) {
    console.error('monacodiff: --browser cannot be used with --no-open or --api-only');
    process.exit(2);
  }
  const browser = values.browser ?? process.env.MONACODIFF_BROWSER;
  if (shouldOpen && browser !== undefined && !browser.trim()) {
    console.error('monacodiff: --browser or MONACODIFF_BROWSER requires a command');
    process.exit(2);
  }

  const prRef = positionals.map(parsePrUrl).find((r) => r !== null) ?? null;
  const paths = positionals.filter((p) => !parsePrUrl(p));
  if (paths.length > (prRef ? 1 : 2) || positionals.length - paths.length > 1) {
    console.error(`monacodiff: too many arguments\n\n${USAGE}`);
    process.exit(2);
  }

  let source: Repo | PathCompare;
  let pr: PrSession | undefined;
  let label: string;
  if (paths.length === 2) {
    const compare = await PathCompare.open(paths[0], paths[1]);
    source = compare;
    label = `${compare.info.left} ↔ ${compare.info.right}`;
  } else {
    const dir = paths[0] ?? process.cwd();
    const opened = prRef ? await openPr(prRef, dir) : { repo: await Repo.open(dir), pr: undefined };
    if (!prRef) await rememberClone(opened.repo).catch(() => {});
    source = opened.repo;
    pr = opened.pr;
    label = opened.repo.root;
  }
  const staticDir = fileURLToPath(new URL('../dist', import.meta.url));
  if (!values['api-only'] && !existsSync(staticDir)) {
    console.error(`monacodiff: ${staticDir} not found. Run \`bun run build\` first.`);
    process.exit(1);
  }

  const server = createAppServer({
    source,
    staticDir: values['api-only'] ? null : staticDir,
    base: values.base,
    pr,
    maxCommits: Number(values['max-commits']) || 200,
  });
  server.listen(Number(values.port ?? 0), '127.0.0.1', () => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : values.port;
    const url = `http://127.0.0.1:${port}/`;
    console.log(`monacodiff: ${label}\n  ${url}\n  Ctrl-C to stop`);
    if (shouldOpen) openBrowser(url, browser);
  });
}

main().catch((err) => {
  console.error(`monacodiff: ${err instanceof GitError ? err.message : err}`);
  process.exit(1);
});

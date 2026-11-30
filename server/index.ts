import app from '../web/index.html';
import { makeApi } from './api';
import { loadConfig } from './config';
import { Store } from './db';
import { Engine } from './engine';
import { createDriver, herdrMissingNote, listNamed, stubTerminal } from './terminal/driver';
import { HostUpdater } from './hostupdate';
import { checkRequest } from './guard';
import { Updater } from './update';
import { privateDataDir } from '../shared/port';

// One bad poll must never take the whole control room down: log it and keep serving.
process.on('unhandledRejection', (e) => console.error(new Date().toISOString(), 'unhandled rejection:', e));
process.on('uncaughtException', (e) => console.error(new Date().toISOString(), 'uncaught exception:', e));

const cfg = loadConfig();
const store = new Store(cfg.dataDir);
privateDataDir(cfg.dataDir); // after the database exists, so its files are covered too
const engine = new Engine(cfg, store, createDriver(cfg));
// herdr in use here but not reachable from this process: its sessions would be missing without a word.
const herdrNote = herdrMissingNote(cfg);
if (herdrNote) { console.warn('shiftboss: ' + herdrNote); engine.pushFeed('shiftboss', herdrNote); }
// After a restart of the computer: the terminal's tabs come back, and the sessions that ran in them resume, without
// anyone opening anything ("terminalRestore": false in the config turns it off).
if (cfg.terminalRestore !== false) {
  void engine.terminal.restore?.().then(
    (n) => { if (n) engine.pushFeed('terminal', `ShiftBoss's terminal is back: ${n} pane${n === 1 ? '' : 's'} from before the restart, and the Claude Code sessions that ran in them are resuming`); },
    (e) => engine.pushFeed('terminal', "ShiftBoss's terminal could not bring its tabs back: " + (e as Error).message.slice(0, 200)),
  );
}
const api = makeApi(engine);
const linked = store.linkOrphanPromises(); // older promises predate the one-task-per-promise rule
if (linked) console.log(`Filed ${linked} task(s) for promises that had none`);
engine.start();

// Self-update: check every 30 minutes (first a minute after start); install when nothing would be cut off.
// Only run.sh restarts us (SHIFTBOSS_SUPERVISED=1); started any other way, it updates and says to restart.
const updater = new Updater({ busy: () => engine.busyReason(), log: (t) => engine.pushFeed('shiftboss', t), supervised: process.env.SHIFTBOSS_SUPERVISED === '1' });
engine.updateStatus = () => (updater.status.supported ? updater.status : null);
void updater.readCurrent().then(() => engine.emit());
const autoCheck = async () => { await updater.check(store.settings().autoUpdate !== false); engine.emit(); };
setTimeout(() => void autoCheck(), 60_000);
setInterval(() => void autoCheck(), 30 * 60_000);
engine.updater = updater;

// The terminal itself (server/hostupdate.ts): a host started by an older ShiftBoss is handed over to this version's
// once every session in it is idle, the main terminal and each named one on its own. Shortly after the start, then
// every minute. Not with the test-only stub terminal.
if (!stubTerminal()) {
  const hostUpdater = new HostUpdater({
    terminals: () => [
      { name: null, driver: engine.terminal },
      ...listNamed(cfg.dataDir).filter((n) => !n.main && n.running).flatMap((n) => { const d = engine.terminal.namedDriver?.(n.name); return d ? [{ name: n.name, driver: d }] : []; }),
    ],
    enabled: () => store.settings().autoHostUpdate !== false,
    busy: () => engine.busyReason({ self: true }),
    hold: (fn) => engine.holdTerminal(fn),
    log: (t) => engine.pushFeed('terminal', t),
  });
  engine.terminalUpdateStatus = () => hostUpdater.status;
  engine.terminalUpdater = hostUpdater;
  hostUpdater.start(() => engine.emit());
}

// If the port is taken (an old copy still shutting down), exit so scripts/run.sh retries in 3 s.
// The uncaughtException handler above would otherwise keep this process alive with no server.
let server: ReturnType<typeof Bun.serve>;
try {
  server = serve();
} catch (e) {
  console.error(new Date().toISOString(), 'could not listen on port', cfg.port, '-', (e as Error).message);
  process.exit(1);
}

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname.startsWith('/api/')) {
    const bad = checkRequest(req, cfg.port);
    if (bad) return Response.json({ error: bad }, { status: 403 });
  }
  const res = await api(req, url);
  return res ?? new Response('Not found', { status: 404 });
}

function serve() { return Bun.serve({
  hostname: '127.0.0.1', // never exposed beyond this machine: the API can prompt sessions
  port: cfg.port,
  idleTimeout: 0, // keep event streams open
  development: process.env.NODE_ENV !== 'production',
  // Pages are plain paths (/needs, /task/T-12): every path that is not the API gets the app, which routes itself.
  routes: { '/api/*': handle, '/*': app },
  fetch: handle,
}); }

console.log(`ShiftBoss on http://127.0.0.1:${server.port}`);

// Open the UI on a first start (scripts/run.sh sets SHIFTBOSS_OPEN=1 only for its first launch, so a
// crash restart or an update does not open another tab). Set "openBrowser": false in the config to stop it.
if (process.env.SHIFTBOSS_OPEN === '1' && cfg.openBrowser !== false) {
  const url = `http://127.0.0.1:${server.port}/`;
  const cmd = process.platform === 'win32' ? ['cmd', '/c', 'start', '', url] : process.platform === 'darwin' ? ['open', url] : ['xdg-open', url];
  try { Bun.spawn(cmd, { stdout: 'ignore', stderr: 'ignore', windowsHide: true }).unref(); } catch { /* no browser on this machine: fine */ }
}

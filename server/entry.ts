// The compiled server's entry (desktop/scripts/build-server.ts). The same binary also runs the built-in terminal's
// host, which the server starts detached as `<binary> __terminal-host <folder>`, and `<binary> attach <pane>`, which
// a new terminal window runs to show one session (server/terminal/builtin/driver.ts).
export {};
const [cmd, arg] = [process.argv[2], process.argv[3]];
if (cmd === '__terminal-host') {
  const { readHostFlags, runHost } = await import('./terminal/driver');
  if (!arg) { console.error('usage: __terminal-host <terminal folder> [--no-restore] [--no-resume] [--resume-gap=<ms>]'); process.exit(2); }
  await runHost(arg, readHostFlags(process.argv));
} else if (cmd === 'attach') {
  const { attachCmd, builtinDir } = await import('./terminal/driver');
  const { loadConfig } = await import('./config');
  process.exit(await attachCmd(builtinDir(loadConfig()), arg));
} else {
  await import('./index');
}

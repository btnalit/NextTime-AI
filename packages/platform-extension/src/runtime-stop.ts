/**
 * Ends the agent runtime — this pi process, and with it the container — when it can no longer be
 * trusted to run on what the platform gave it. pi catches whatever an extension handler throws and
 * carries on (`dist/core/extensions/runner.js`), so throwing would stop nothing; exiting does, at
 * once, before a request that is waiting on the handler goes out. agent-host reports the Turn as
 * interrupted (a Worker's run as failed), and the next container starts from a freshly built config
 * directory. One line on stderr says why, in the form of `entrypoint.sh`'s own checks.
 */
export type StopRuntime = (check: string, reason: string) => void;

export const stopRuntime: StopRuntime = (check, reason) => {
  console.error(`nexttime-runtime check=${check} result=fail reason=${reason}`);
  process.exit(1);
};

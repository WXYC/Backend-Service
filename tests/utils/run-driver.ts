/**
 * Runs a child-process driver's `main`, then exits: code 0 on success, or code 1 after printing the error.
 *
 * The exit is explicit because an open database pool would keep the process alive, and it waits for both streams
 * because `process.exit` drops output still queued for a pipe.
 */
export const runDriver = (main: () => Promise<void>): void => {
  // An empty write calls back only once everything queued before it has been written.
  const exitAfterFlush = (code: number): void => {
    process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
  };

  main().then(
    () => exitAfterFlush(0),
    (err) => {
      console.error(err);
      exitAfterFlush(1);
    }
  );
};

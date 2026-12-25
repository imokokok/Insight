// Retained as a compatibility entry point for the retired command.
process.stderr.write(
  'Turso price migration is retired. The feed registry and hourly snapshots use D1.' + '\n'
);
process.exitCode = 1;

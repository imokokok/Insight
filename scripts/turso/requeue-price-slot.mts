// Retained as a compatibility entry point for the retired command.
process.stderr.write(
  'Turso price requeue is retired. Use the D1 feed operations workflow for recovery.' + '\n'
);
process.exitCode = 1;

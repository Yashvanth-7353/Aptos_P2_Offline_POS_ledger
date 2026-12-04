/**
 * Process entry point.
 *
 * One codebase, several process roles (`STACK.md` §2). A role that is not implemented fails loudly
 * instead of pretending to run, so a Compose or Docker typo cannot look like a healthy process.
 */

const role = process.argv[2];

if (role === 'api') {
  const { startApi } = await import('./bootstrap/api.js');
  await startApi();
} else if (role === 'worker') {
  const [{ startWorker }, { SalesBatchProcessor }] = await Promise.all([
    import('./bootstrap/worker.js'),
    import('./modules/sales/infrastructure/sales-batch-processor.js'),
  ]);

  startWorker(new SalesBatchProcessor());
} else if (role === 'day-close') {
  const { startDayClose } = await import('./bootstrap/day-close.js');
  startDayClose();
} else {
  process.stderr.write(
    `Unsupported process role: ${role ?? '(none)'}. Supported roles: "api", "worker", "day-close".\n`,
  );
  process.exitCode = 1;
}

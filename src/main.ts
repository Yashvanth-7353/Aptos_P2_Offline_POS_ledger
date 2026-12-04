/**
 * Process entry point.
 *
 * One codebase, several process roles (`STACK.md` §2). Only the API role exists so far; a role that
 * is not implemented fails loudly instead of pretending to run, so a Compose or Docker typo cannot
 * look like a healthy process.
 */

const role = process.argv[2];

if (role !== 'api') {
  process.stderr.write(
    `Unsupported process role: ${role ?? '(none)'}. Only "api" is implemented so far.\n`,
  );
  process.exitCode = 1;
} else {
  const { startApi } = await import('./bootstrap/api.js');
  await startApi();
}

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startServer } from './index.js';

/**
 * Executable backend entry point.
 *
 * `startServer()` is invoked exactly once here, and only when this module is the
 * process entry file. Importing this module (for example from a test) does not start
 * the HTTP listener, the notification worker, or the SIGINT/SIGTERM handlers.
 *
 * Run it through the package scripts:
 *   npm run build --workspace @fincore/backend
 *   npm start --workspace @fincore/backend
 */
function isDirectExecution(): boolean {
  const entryPath = process.argv[1];
  if (entryPath === undefined) {
    return false;
  }
  return import.meta.url === pathToFileURL(resolve(entryPath)).href;
}

if (isDirectExecution()) {
  startServer();
}

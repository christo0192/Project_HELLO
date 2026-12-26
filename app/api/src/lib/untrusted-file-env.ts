/**
 * lib/untrusted-file-env.ts: the environment of a child process that opens a
 * file a stranger uploaded (the resume reader and the virus scanner).
 *
 * A child inherits every setting of this server unless it is told otherwise,
 * the database service key and the provider keys included. These two need none
 * of them, so a flaw in a PDF, Word or archive reader must not find them there.
 * This is extra protection, not a sandbox: the child still runs as the same user.
 *
 * On Windows (development only) Node itself adds the few names a process cannot
 * start without, such as SYSTEMROOT and TEMP, so they are not listed here.
 */

/** The only settings such a child is given. Adding one hands it to the readers above. */
export const UNTRUSTED_FILE_ENV_NAMES = Object.freeze(['PATH', 'NODE_ENV', 'NODE_OPTIONS', 'HOME', 'TMPDIR'] as const);

/** Those settings of `source` that are set; anything else is left out. */
export function untrustedFileEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of UNTRUSTED_FILE_ENV_NAMES) {
    if (source[name] !== undefined) env[name] = source[name];
  }
  return env;
}

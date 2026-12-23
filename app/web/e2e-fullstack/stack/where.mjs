/** Where the pieces of the local stack listen, and where it keeps its files. */
import path from 'node:path';

// Below Windows' and Linux's temporary port ranges, so no outgoing connection can be sitting on one of these.
const first = Number(process.env.ROLE_SUITE_PORT ?? 25510);
export const PORTS = { postgres: first, postgrest: first + 1, gateway: first + 2, api: first + 3, web: first + 4, brain: first + 5, ready: first + 6 };
export const origin = (port) => `http://127.0.0.1:${port}`;
/** The checkout under test: this one, or another (`ROLE_SUITE_REPO`), e.g. an older commit to compare with. */
export const REPO = path.resolve(process.env.ROLE_SUITE_REPO ?? path.join(import.meta.dirname, '../../../..'));
export const WORK = path.resolve(process.env.ROLE_SUITE_WORK ?? path.join(import.meta.dirname, '../.work'));

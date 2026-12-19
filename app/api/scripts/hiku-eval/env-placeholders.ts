/**
 * Calibration slice 2 (review finding 6): the evaluation talks to no database, but a module it loads could read
 * the server's settings. Harmless placeholders, set only when unset, so a run never needs real ones. Imported
 * first by run.ts. A placeholder URL points at a closed local port.
 */
process.env.SUPABASE_URL ??= 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'x';

export {};

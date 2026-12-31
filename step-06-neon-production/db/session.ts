import type { Client } from "pg";

/** Session timeouts applied to Node-side direct connections. */
export const SESSION_LOCK_TIMEOUT = "5s";
export const SESSION_STATEMENT_TIMEOUT = "60s";
export const SESSION_IDLE_IN_TRANSACTION_TIMEOUT = "60s";

/**
 * Bounds how long migration, seed and verification sessions wait on locks or
 * run a statement, so a stuck operation fails clearly instead of hanging.
 * Neon recommends a direct connection for this kind of session work.
 */
export async function configureSessionTimeouts(client: Client): Promise<void> {
  await client.query(
    `SELECT set_config('lock_timeout', $1, false),
            set_config('statement_timeout', $2, false),
            set_config('idle_in_transaction_session_timeout', $3, false)`,
    [SESSION_LOCK_TIMEOUT, SESSION_STATEMENT_TIMEOUT, SESSION_IDLE_IN_TRANSACTION_TIMEOUT],
  );
}

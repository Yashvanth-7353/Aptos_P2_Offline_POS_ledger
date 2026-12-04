/**
 * Static identity of the central service.
 *
 * The name labels structured logs and health responses (T008, T032). Keeping it
 * in one module stops several components from hardcoding different strings.
 */
export const SERVICE_NAME = 'aptos-p2-pos-ledger';

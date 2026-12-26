/** Fixed codes only: never a number, a digest, a call id, a machine id, an address or a provider's text. */
import { createLogger } from '../../../lib/logger.js';

export interface Logger {
  info(code: string, detail?: string): void;
  warn(code: string, detail?: string): void;
}

export function inboundServerLogger(): Logger {
  const logger = createLogger('phone-inbound-server');
  const meta = (code: string, detail?: string): { error_category: string; error_type?: string } =>
    (detail === undefined ? { error_category: code } : { error_category: code, error_type: detail });
  return {
    info: (code, detail) => { logger.info('unknown_event', meta(code, detail)); },
    warn: (code, detail) => { logger.warn('unknown_event', meta(code, detail)); },
  };
}

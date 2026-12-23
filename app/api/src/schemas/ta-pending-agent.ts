/**
 * The TA-pending assistant (M059): strict request shapes (an unknown key is a 400).
 */
import { z } from 'zod';
import { uuidSchema } from './common.js';

/** The request a TA types: 3 to 1,000 characters once trimmed, no NUL. */
export const taAgentRunBody = z.object({
  request: z.string().max(4000)
    .transform((v) => v.trim())
    .refine((v) => v.length >= 3 && v.length <= 1000 && !v.includes('\u0000')),
}).strict();

export const taAgentRunParams = z.object({ id: uuidSchema }).strict();

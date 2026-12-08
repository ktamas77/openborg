import { z } from 'zod'

// One limit for the web workspace, MCP and the runtime manager.
export const clipboardLimit = 20000
// A request that carries the longest text, with every character escaped in JSON, stays under this size.
export const clipboardRequest = 128 * 1024
export const clipboardText = z.string().max(clipboardLimit, 'Clipboard text can hold up to 20,000 characters')
  .refine(text => !text.includes('\0'), 'Clipboard text cannot contain a null character')

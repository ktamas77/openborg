// Prints a private .env for an installation that runs the published images:
//   (umask 077; set -C; docker run --rm ktamas77/openborg:VERSION node apps/control/new-env.ts > .env)
// The subshell creates the file private and refuses to replace an existing one.
// infrastructure/deployment/local-env.sh writes the same settings for a checkout.
import { randomBytes } from 'node:crypto'

const secret = (bytes: number) => randomBytes(bytes).toString('hex')
process.stdout.write([
  'OPENBORG_PASSWORD=' + secret(18),
  'RUNTIME_OWNER_TOKEN=' + secret(32),
  'RUNTIME_RUN_TOKEN=' + secret(32),
  'OPENBORG_VAULT_KEY=' + secret(32),
  'POSTGRES_PASSWORD=' + secret(24),
  'ANTHROPIC_API_KEY=', 'OPENAI_API_KEY=', 'XAI_API_KEY=', 'GEMINI_API_KEY=', 'OPENROUTER_API_KEY=',
].join('\n') + '\n')

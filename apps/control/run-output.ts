// Reply text travels from the dispatcher to the API through PostgreSQL notifications.
// Each event carries its offset in the reply, so a reader can detect gaps and repeats.
export const runOutputChannel = 'openborg_run_output'
export type RunOutput = { agent: string; run: string; at: number; text: string }

// PostgreSQL limits a notification to 8,000 bytes. One UTF-16 unit takes at most six bytes
// once JSON escapes it, so 1,000 units always fit with the rest of the event.
const unitsPerEvent = 1000

export function runOutputPayloads(agent: string, run: string, at: number, text: string) {
  const payloads: string[] = []
  for (let offset = 0; offset < text.length; offset += unitsPerEvent) {
    const event: RunOutput = { agent, run, at: at + offset, text: text.slice(offset, offset + unitsPerEvent) }
    payloads.push(JSON.stringify(event))
  }
  return payloads
}

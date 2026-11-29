export function providerOutputFilter(secret?: string) {
  let pending = ''
  const replacement = secret && '[redacted]'.includes(secret) ? '' : '[redacted]'
  const redact = (value: string) => secret ? value.replaceAll(secret, replacement) : value
  return {
    redact,
    write(delta: string) {
      if (!secret) return delta
      const text = pending + delta
      let endOfMatch = 0
      const cleaned = text.replaceAll(secret, (_match, index: number) => {
        endOfMatch = index + secret.length
        return replacement
      })
      const remainder = text.slice(endOfMatch)
      let held = Math.min(secret.length - 1, remainder.length)
      while (held > 0 && !secret.startsWith(remainder.slice(-held))) held--
      // Retain only a suffix that could become a credential in the next chunk.
      pending = held ? remainder.slice(-held) : ''
      return cleaned.slice(0, cleaned.length - held)
    },
    finish() {
      const remaining = pending
      pending = ''
      return remaining
    },
  }
}

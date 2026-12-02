// Reply text streams in as pieces with their offset in the reply. The saved reply from the runs API
// is the source of truth. Streamed text runs ahead of it and gives way when the two disagree.
export type OutputDelta = { at: number; text: string }
export type LiveOutput = { text: string; pending: OutputDelta[] }

export function mergeOutput(live: LiveOutput | undefined, saved: string, delta?: OutputDelta): LiveOutput {
  let text = live?.text ?? ''
  let pending = live?.pending ?? []
  if (!text.startsWith(saved) && !saved.startsWith(text)) {
    // A retried run writes its reply again from the start.
    text = saved
    pending = []
  } else if (saved.length > text.length) text = saved
  if (delta) {
    if (delta.at === 0 && !text.startsWith(delta.text) && !delta.text.startsWith(text)) {
      text = ''
      pending = []
    }
    // Pieces past a gap wait until the saved reply or a later piece reaches them.
    pending = [...pending, delta].slice(-200)
  }
  for (let progressed = true; progressed;) {
    progressed = false
    pending = pending.filter(piece => {
      if (piece.at > text.length) return true
      const overlap = text.length - piece.at
      if (overlap < piece.text.length && text.endsWith(piece.text.slice(0, overlap))) {
        text += piece.text.slice(overlap)
        progressed = true
      }
      return false
    })
  }
  return { text, pending }
}

// Called with each saved copy of the conversation. Text can arrive before the page has loaded its run,
// so an entry stays until its run is known to have ended.
export function reconcileOutputs(live: Record<string, LiveOutput>, runs: { id: string; output: string; active: boolean }[]) {
  const known = new Set(runs.map(run => run.id))
  const next: Record<string, LiveOutput> = {}
  for (const id of Object.keys(live).filter(id => !known.has(id)).slice(-4)) next[id] = live[id]
  for (const run of runs) if (run.active) next[run.id] = mergeOutput(live[run.id], run.output)
  return Object.keys(next).length || Object.keys(live).length ? next : live
}

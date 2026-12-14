// An agent's computer that nobody has used for a while is stopped, so that the memory its browser holds goes back to
// the host. Its home, workspace and browser profile stay, and it starts again when a task or the owner needs it.
// The owner chooses the time for all agents in Settings, or turns it off. The control plane keeps the setting, and
// the runtime manager knows when each computer was last used. These are shared by both and by the web app.

// Minutes without use before a computer stops, from 5 to a day. 0 keeps computers on until the owner stops them.
export const idleRange = { least: 5, most: 1440 }
export const standardIdleMinutes = 30
// What the workspace offers. An amount that was set through the API is offered too, so that saving keeps it.
export const idleChoices = (minutes: number) => [...new Set([0, 15, 30, 60, 120, 240, minutes])].sort((a, b) => a - b)
export const idleChoiceText = (minutes: number) =>
  minutes === 0 ? 'Never' : minutes % 60 ? `After ${minutes} minutes` : minutes === 60 ? 'After 1 hour' : `After ${minutes / 60} hours`

// The setting as SQL, for a query that needs it.
export const idleMinutesSql = `COALESCE((SELECT minutes FROM computer_idle_stop), ${standardIdleMinutes})`

// Whether a computer last used at the given time has been idle long enough to stop. A computer the runtime manager
// has not seen used since it started, as after an upgrade of OpenBorg, counts from then on.
export const idleLongEnough = (lastUsed: number, now: number, seconds: number) => seconds > 0 && now - lastUsed >= seconds * 1000

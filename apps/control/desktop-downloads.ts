import { z } from 'zod'

export const desktopReleasesUrl = 'https://github.com/ktamas77/openborg/releases'
const targets = [
  { label: 'macOS · Apple Silicon', suffix: 'mac-arm64.dmg' },
  { label: 'macOS · Intel', suffix: 'mac-x64.dmg' },
  { label: 'Windows · 64-bit', suffix: 'win-x64.exe' },
  { label: 'Linux · Debian / Ubuntu', suffix: 'linux-amd64.deb' },
] as const

const releaseShape = z.object({
  tag_name: z.string().regex(/^v\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i),
  draft: z.boolean(), prerelease: z.boolean(), published_at: z.iso.datetime(),
  assets: z.array(z.object({ name: z.string(), state: z.string(), size: z.number(), browser_download_url: z.string() })),
})

function links(tag: string, preview: boolean) {
  const base = desktopReleasesUrl + '/download/' + tag + '/'
  return {
    version: tag, preview,
    releaseUrl: desktopReleasesUrl + '/tag/' + tag,
    checksumsUrl: base + 'SHA256SUMS',
    installers: targets.map(({ label, suffix }) => {
      const name = 'OpenBorg-' + tag.slice(1) + '-' + suffix
      return { label, name, url: base + name }
    }),
  }
}

export type DesktopDownloads = ReturnType<typeof links>

export function selectDesktopDownloads(input: unknown): DesktopDownloads | undefined {
  if (!Array.isArray(input)) return
  const releases = input.flatMap(value => {
    const result = releaseShape.safeParse(value)
    return result.success && !result.data.draft ? [result.data] : []
  }).sort((a, b) => Number(a.prerelease) - Number(b.prerelease) || Date.parse(b.published_at) - Date.parse(a.published_at))
  for (const release of releases) {
    const download = links(release.tag_name, release.prerelease)
    const available = new Set(release.assets.filter(asset => asset.state === 'uploaded' && asset.size > 0).map(asset => asset.browser_download_url))
    if (available.has(download.checksumsUrl) && download.installers.every(item => available.has(item.url))) return download
  }
}

let saved = links('v1.0.0', false)
let expires = 0
let inFlight: Promise<DesktopDownloads> | undefined

export function desktopDownloads() {
  if (Date.now() < expires) return Promise.resolve(saved)
  if (!inFlight) {
    inFlight = (async () => {
      try {
        const response = await fetch('https://api.github.com/repos/ktamas77/openborg/releases?per_page=20', {
          headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
          redirect: 'error', signal: AbortSignal.timeout(4000),
        })
        if (!response.ok) throw new Error('Desktop releases unavailable')
        const latest = selectDesktopDownloads(await response.json())
        if (latest) saved = latest
        expires = Date.now() + 5 * 60_000
      } catch {
        expires = Date.now() + 60_000
      }
      return saved
    })().finally(() => { inFlight = undefined })
  }
  return inFlight
}

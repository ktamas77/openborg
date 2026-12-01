import { useEffect, useRef, useState } from 'react'
import type { DesktopDownloads } from '../control/desktop-downloads.ts'

export function DownloadDesktop({ close, request }: {
  close: () => void; request: <T>(path: string) => Promise<T>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [release, setRelease] = useState<DesktopDownloads>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    dialog.current?.showModal()
    let stopped = false
    request<DesktopDownloads>('/desktop-downloads').then(result => {
      if (!stopped) setRelease(result)
    }).catch(() => { if (!stopped) setFailed(true) })
    return () => { stopped = true }
  }, [request])

  return <dialog className="desktop-downloads" ref={dialog} onCancel={close} aria-labelledby="download-title">
    <div className="create-form">
      <div className="key-row"><h2 id="download-title">Desktop app</h2><button onClick={close}>Close</button></div>
      {release ? <>
        <p className="download-version">{release.version}{release.preview ? ' · Preview' : ' · Stable release'}</p>
        <ul className="download-platforms">
          {release.installers.map(installer => {
            const extension = installer.name.split('.').at(-1)
            const platform = extension === 'dmg' ? 'apple' : extension === 'exe' ? 'windows' : 'linux'
            return <li key={installer.name}>
              <a className="download-platform" href={installer.url} target="_blank" rel="noreferrer">
                <svg className="platform-icon" aria-hidden="true"><use href={'/brand/os-icons.svg#' + platform} /></svg>
                <span>{installer.label}</span>
                <span className="download-extension" aria-hidden="true">.{extension}</span>
                <svg className="download-arrow" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 3v12m-5-5 5 5 5-5M4 17v4h16v-4" />
                </svg>
              </a>
            </li>
          })}
        </ul>
        <nav className="download-links" aria-label="Release details">
          <a href={release.checksumsUrl} target="_blank" rel="noreferrer">Checksums</a>
          <a href={release.releaseUrl} target="_blank" rel="noreferrer">Release notes</a>
        </nav>
      </> : failed ? <p role="alert">Could not load the installers. <a href="https://github.com/ktamas77/openborg/releases" target="_blank" rel="noreferrer">Open GitHub Releases</a></p> : <p role="status">Loading downloads…</p>}
    </div>
  </dialog>
}

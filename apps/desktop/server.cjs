'use strict'

// An address on this computer, where OpenBorg runs in local Docker.
const loopback = url => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)

function parseServer(input) {
  const url = new URL(input.trim())
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url))) {
    throw new Error('Use HTTPS for a remote server, or HTTP for local Docker.')
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Enter the server address without credentials, a path, or a query.')
  }
  return url
}

function sameOrigin(input, origin) {
  try {
    const url = new URL(input)
    return ['http:', 'https:'].includes(url.protocol)
      && !url.username && !url.password && url.origin === origin
  } catch {
    return false
  }
}

// A workspace link the system browser may open: a web address on another site, with nothing a local program would handle.
function externalLink(input, origin) {
  try {
    const url = new URL(input)
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.origin !== origin) return url.href
  } catch {
    // Not an address.
  }
  return undefined
}

module.exports = { externalLink, loopback, parseServer, sameOrigin }

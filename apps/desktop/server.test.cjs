'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { externalLink, parseServer, sameOrigin } = require('./server.cjs')

test('desktop accepts HTTPS servers and loopback Docker only', () => {
  for (const address of ['https://borg.example', 'http://localhost:4080', 'http://127.0.0.1:4080', 'http://[::1]:4080']) {
    assert.equal(parseServer(address).origin, address)
  }
  for (const address of ['http://borg.example', 'http://localhost.example', 'http://localhost@borg.example',
    'file:///tmp/openborg', 'https://me:secret@borg.example', 'https://borg.example/?secret=1',
    'https://borg.example/path', 'https://borg.example/#token']) {
    assert.throws(() => parseServer(address), address)
  }
})

test('desktop confines workspace navigation to its configured web origin', () => {
  const origin = 'https://borg.example'
  assert(sameOrigin(origin + '/agents', origin))
  for (const target of ['https://borg.example.evil', 'https://borg.example:4080', 'http://borg.example',
    'javascript:void(0)', 'about:blank', 'file:///tmp/openborg', 'blob:https://borg.example/id']) {
    assert.equal(sameOrigin(target, origin), false, target)
  }
})

test('desktop hands only web links to other sites to the system browser', () => {
  const origin = 'https://borg.example'
  for (const link of ['https://github.com/ktamas77/openborg/releases/download/v1.16.0/SHA256SUMS', 'http://example.com/', 'https://borg.example:4080/']) {
    assert.equal(externalLink(link, origin), link)
  }
  for (const link of ['https://borg.example/api/state', 'file:///etc/passwd', 'javascript:alert(1)', 'mailto:owner@example.com',
    'ms-msdt:/id', 'smb://files.example/share', 'about:blank', 'https://me:secret@example.com/', 'not an address', '']) {
    assert.equal(externalLink(link, origin), undefined, link)
  }
})

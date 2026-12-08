import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const folder = 'infrastructure/dockerhub/'
const repositories: Record<string, { description: string; overview: string }> = JSON.parse(readFileSync(folder + 'repositories.json', 'utf8'))

test('Docker Hub texts fit its limits and point at each other and at the source', () => {
  assert.deepEqual(Object.keys(repositories), ['ktamas77/openborg', 'ktamas77/openborg-agent'])
  for (const [name, { description, overview }] of Object.entries(repositories)) {
    // Docker Hub cuts a short description at 100 characters and an overview at 25,000.
    assert.ok(description.length > 20 && description.length <= 100, name)
    const text = readFileSync(folder + overview, 'utf8')
    assert.ok(text.length < 25000, name)
    assert.match(text, /https:\/\/github\.com\/ktamas77\/openborg\b/)
    const other = Object.keys(repositories).find(key => key !== name)
    assert.ok(text.includes('https://hub.docker.com/r/' + other), name + ' should link to ' + other)
  }
})

test('the Docker Hub quick start is the quick start in the README', () => {
  const block = (text: string) => /```sh\n(mkdir openborg[\s\S]*?)```/.exec(text)?.[1]
  const readme = block(readFileSync('README.md', 'utf8'))
  assert.ok(readme?.includes('docker compose up -d'))
  assert.equal(block(readFileSync(folder + 'openborg.md', 'utf8')), readme)
})

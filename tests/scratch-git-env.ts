// These tests build scratch repositories. Under a git hook, `git bisect run`, or `git rebase --exec`,
// git's own environment would point their commands at the developer's repository instead.
import { execFileSync } from 'node:child_process'

for (const name of execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).split('\n')) {
  if (name) delete process.env[name]
}

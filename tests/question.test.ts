import assert from 'node:assert/strict'
import { test } from 'node:test'
import { availableTools, systemPrompt, type ModelTurn } from '../apps/control/model-tools.ts'
import { questionText, taskQuestion } from '../apps/control/question.ts'

test('a question needs two to four short answers', () => {
  const asked = { question: ' Which report should I send? ', options: ['The March report ', 'The April report'] }
  const question = taskQuestion.parse(asked)
  assert.deepEqual(question, { question: 'Which report should I send?', options: ['The March report', 'The April report'] })
  assert.equal(questionText(question), 'Which report should I send?\n1. The March report\n2. The April report')
  assert.ok(taskQuestion.safeParse({ question: 'x'.repeat(300), options: ['1', '2', '3', 'x'.repeat(80)] }).success)
  for (const refused of [
    { ...asked, options: ['Only one'] }, { ...asked, options: ['1', '2', '3', '4', '5'] }, { ...asked, options: ['Fine', ' '] },
    { ...asked, options: ['Fine', 'x'.repeat(81)] }, { ...asked, options: 'Yes' }, { ...asked, options: ['Fine', 2] },
    { ...asked, question: 'x'.repeat(301) }, { ...asked, question: ' ' }, { options: asked.options },
  ]) assert.ok(!taskQuestion.safeParse(refused).success, JSON.stringify(refused))
})

test('only a task that a person can answer is offered the question tool', () => {
  const turn: ModelTurn = {
    model: 'fixture-model', maxTurns: 40, instructions: '', history: [], signal: AbortSignal.abort(),
    output: () => {}, tool: async () => ({}), beginCall: async () => {}, reportUsage: async () => {},
  }
  const offered = (task: ModelTurn) => [availableTools(task).some(tool => tool.name === 'ask_question'), systemPrompt(task).includes('ask_question')]
  assert.deepEqual(offered({ ...turn, canAsk: true }), [true, true])
  assert.deepEqual(offered(turn), [false, false])
})

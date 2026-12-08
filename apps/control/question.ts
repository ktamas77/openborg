import { z } from 'zod'

// A task can end with one question and the answers the agent offers. Nothing waits: the answer comes as the next
// request in the conversation, typed or chosen from the options.
export const questionSize = { question: 300, options: 4, option: 80 }
export const taskQuestion = z.object({
  question: z.string().trim().min(1).max(questionSize.question),
  options: z.array(z.string().trim().min(1).max(questionSize.option)).min(2).max(questionSize.options),
})
export type TaskQuestion = z.infer<typeof taskQuestion>
// The question as plain text, for Slack and for the conversation a later task reads.
export const questionText = ({ question, options }: TaskQuestion) => question + '\n' + options.map((option, index) => (index + 1) + '. ' + option).join('\n')

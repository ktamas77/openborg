import { z } from 'zod'

// The steps an agent lists for one task. Each call sends the whole list, which replaces the one before.
export const checklistStatuses = ['pending', 'in_progress', 'done'] as const
export type ChecklistItem = { text: string; status: typeof checklistStatuses[number] }
export const checklistSize = { items: 30, text: 200 }
export const checklistItems = z.array(z.object({
  text: z.string().trim().min(1).max(checklistSize.text), status: z.enum(checklistStatuses),
})).max(checklistSize.items)

// What a later task reads when this one stopped at a limit.
const marks = { pending: '[ ]', in_progress: '[~]', done: '[x]' }
export const checklistText = (items: ChecklistItem[]) => items.map(item => marks[item.status] + ' ' + item.text).join('\n')

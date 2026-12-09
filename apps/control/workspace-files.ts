import { z } from 'zod'

export const maxWorkspaceBytes = 4 * 1024 * 1024
export const maxWorkspaceRequest = Math.ceil(maxWorkspaceBytes * 4 / 3) + 1024
export const workspaceName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,127}$/, 'Use letters, numbers, spaces, dots, underscores, or hyphens in the filename')
// Files are read and written in the agent's own workspace, or in the folder that the owner shares between agent computers.
export const fileFolder = z.enum(['workspace', 'shared']).default('workspace')
export const sharedAccess = z.enum(['off', 'read', 'write'])
export type SharedAccess = z.infer<typeof sharedAccess>
// The owner's switch for all agents, as SQL. No row means the folder is on.
export const sharedFolderOn = 'COALESCE((SELECT enabled FROM shared_folder), true)'
// What an agent's computer gets of the shared folder: the agent's own setting while the folder is on for the
// installation, and nothing while the owner has turned it off for all agents.
export const sharedAccessSql = `CASE WHEN ${sharedFolderOn} THEN agents.shared_folder ELSE 'off' END`
// Whether a computer has more of the shared folder than its agent may have now.
export const sharedExceeds = (has: SharedAccess, allowed: SharedAccess) => sharedAccess.options.indexOf(has) > sharedAccess.options.indexOf(allowed)
export const workspaceUpload = z.object({ name: workspaceName, data: z.base64().max(maxWorkspaceRequest), folder: fileFolder })

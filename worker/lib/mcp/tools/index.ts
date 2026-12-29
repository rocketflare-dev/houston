// Every tool, in the order clients list them. Loaded without the MCP SDK by the parity check: cli/src/tools.ts says which
// command each one is.
import type { Tool } from '../tool'
import { adminTools } from './admin'
import { authTools } from './auth'
import { cubeTools } from './cube'
import { dashboardTools } from './dashboards'
import { dbTools } from './db'
import { issueTools } from './issues'
import { llmTools } from './llm'
import { monitorTools } from './monitors'
import { overviewTools } from './overview'
import { pricesTools } from './prices'
import { searchTools } from './search'

export const TOOLS: Tool[] = [...overviewTools, ...adminTools, ...issueTools, ...searchTools, ...dbTools, ...llmTools, ...pricesTools, ...monitorTools, ...cubeTools, ...dashboardTools, ...authTools]

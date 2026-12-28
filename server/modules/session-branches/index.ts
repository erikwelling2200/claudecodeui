// recordSessionBranchFromToolUse: used by the Claude runtime's PostToolUse hook to record the branch each edit or commit landed on.
export { recordSessionBranchFromToolUse } from './services/session-branches.service.js';
// sessionBranchesRoutes: used by the server entrypoint to serve a chat's branches at `/api/session-branches`.
export { sessionBranchesRoutes } from './session-branches.routes.js';

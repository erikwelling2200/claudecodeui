// commentsRoutes: mounted by the server entrypoint at `/api/comments` (JWT protected).
export { commentsRoutes } from './comments.routes.js';
// commentsService: used by the chat-tools MCP routes, through which Claude reads and answers comment threads.
export { commentsService } from './comments.service.js';

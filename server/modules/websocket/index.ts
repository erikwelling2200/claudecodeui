export { WS_OPEN_STATE, connectedClients } from './services/websocket-state.service.js';
export { createWebSocketServer } from './services/websocket-server.service.js';
export { chatRunRegistry, onRunSettled } from './services/chat-run-registry.service.js';
// Consumed by the providers module's sessions watcher, which announces the
// sessions it (re)indexed from disk through the same builder the chat gateway
// uses, so both paths put the identical delta on the wire.
export { broadcastSessionUpserted, broadcastSessionUpsertedBatch } from './services/session-upsert-broadcast.service.js';
// runDetachedChatTurn: used by the scheduled-messages module to run a turn
// from a timer, with no socket to stream to or report errors on.
export { runDetachedChatTurn } from './services/chat-websocket.service.js';
// readStoredToolsSettings: used by the chat-tools module to ask whether a chat's process takes a resumed turn under
// the tool rules that turn will run with.
export { readStoredToolsSettings } from './services/chat-websocket.service.js';
// onTurnDispatched: used by the cache-keepalive module to send its pings with the options of the chat's own turns.
export { onTurnDispatched } from './services/chat-websocket.service.js';
// broadcastRemoteControl: used by the chat-tools module to tell every client
// that a thread it started follows its parent's Remote Control.
export { broadcastRemoteControl } from './services/chat-websocket.service.js';
// stopAppSessionProcesses: wired into the providers module's sessions service in
// server/index.ts, which stops a session's runs and shell ptys before archiving it.
export { stopAppSessionProcesses } from './services/session-process-stop.service.js';
export type { ProviderRuntimeGateway } from './services/chat-websocket.service.js';

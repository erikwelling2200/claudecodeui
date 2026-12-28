#!/usr/bin/env node
// Load environment variables before other imports execute.
import './load-env.js';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';

import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';

import { AppError, findApplicationRoot, getModuleDirectory, IS_PLATFORM, terminalTextStyles } from '@/shared/utils.js';
import {
    closeSessionsWatcher,
    initializeSessionsWatcher,
    providerRuntimeService,
    sessionsService,
} from '@/modules/providers/index.js';
import { chatRunRegistry, createWebSocketServer, stopAppSessionProcesses } from '@/modules/websocket/index.js';

import { getConnectableHost } from '../shared/networkHosts.js';

import { createGitModule } from './modules/git/index.js';
import {
    authenticateToken,
    authenticateWebSocket,
    authRoutes,
    validateApiKey,
} from './modules/auth/index.js';
import { taskmasterRoutes } from './modules/taskmaster/index.js';
import { commandsRoutes } from './modules/commands/index.js';
import { settingsRoutes } from './modules/settings/index.js';
import { createSystemModule } from './modules/system/index.js';
import { createAgentModule } from './modules/agent/index.js';
import projectModuleRoutes from './modules/projects/projects.routes.js';
import { importProjectFoldersFromClaudeTranscripts } from './modules/projects/index.js';
import notificationRoutes from './modules/notifications/notifications.routes.js';
import { userRoutes } from './modules/user/index.js';
import {
    getPluginPort,
    pluginsRoutes,
    startEnabledPluginServers,
    stopAllPlugins,
} from './modules/plugins/index.js';
import providerRoutes from './modules/providers/provider.routes.js';
import { voiceRoutes } from './modules/voice/index.js';
import { claudeAccounts, usageRoutes, workdayPing } from './modules/usage/index.js';
import {
    closeLimitContinue,
    closeScheduledMessageDispatcher,
    initializeLimitContinue,
    initializeScheduledMessageDispatcher,
    scheduledMessagesRoutes,
} from './modules/scheduled-messages/index.js';
import { cacheKeepaliveRoutes, closeCacheKeepalive, initializeCacheKeepalive } from './modules/cache-keepalive/index.js';
import browserUseRoutes from './modules/browser-use/browser-use.routes.js';
import { assetsRoutes } from './modules/assets/index.js';
import { chatToolsMcpRoutes, chatToolsRoutes, chatToolsService } from './modules/chat-tools/index.js';
import { fileTreeRoutes } from './modules/file-tree/index.js';
import { csharpLanguageRoutes } from './modules/csharp-language/index.js';
import { worktreesRoutes } from './modules/worktrees/index.js';
import { worktreeClaimsRoutes } from './modules/worktree-claims/index.js';
import { sessionBranchesRoutes } from './modules/session-branches/index.js';
import { sessionTasksRoutes } from './modules/session-tasks/index.js';
import { commentsRoutes } from './modules/comments/index.js';
import browserUseMcpRoutes from './modules/browser-use/browser-use-mcp.routes.js';
import { browserUseService } from './modules/browser-use/browser-use.service.js';
import { initializeDatabase, sessionsDb } from './modules/database/index.js';
import { configureWebPush } from './modules/notifications/index.js';
import { warmChatSearchIndex } from './modules/providers/services/chat-search.service.js';

const __dirname = getModuleDirectory(import.meta.url);
// The server source runs from /server, while the compiled output runs from /dist-server/server.
// Resolving the app root once keeps every repo-level lookup below aligned across both layouts.
const APP_ROOT = findApplicationRoot(__dirname);
const installMode = fs.existsSync(path.join(APP_ROOT, '.git')) ? 'git' : 'npm';
// Version of the code that is actually running, captured once at process
// startup. This intentionally does NOT re-read package.json per request: after
// an update replaces the files on disk, package.json reflects the NEW version
// while this long-lived process still runs the OLD code. The frontend bundle is
// rebuilt on update, so a mismatch between this value and the frontend's
// build-time version means the server was updated but not restarted.
const RUNNING_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version || null;
    } catch {
        return null;
    }
})();
// Lets a client tell a restarted server from the one it asked to restart.
const SERVER_STARTED_AT = new Date().toISOString();

const SERVER_PORT = Number.parseInt(process.env.SERVER_PORT || '3001', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DISPLAY_HOST = getConnectableHost(HOST);
const VITE_PORT = process.env.VITE_PORT || 5173;
const LOCAL_SERVER_MARKER_PATH = path.join(os.homedir(), '.cloudcli', 'local-server.json');
// Set by a self-spawned replacement: the port is still held by the process it replaces, so listening is retried.
const REPLACES_PID = process.env.CLOUDCLI_REPLACES_PID ? Number.parseInt(process.env.CLOUDCLI_REPLACES_PID, 10) : null;

const systemRoutes = createSystemModule({
    appRoot: APP_ROOT,
    installMode,
    isPlatform: IS_PLATFORM,
    restart: {
        isSupervised: process.env.CLOUDCLI_SUPERVISED === '1',
        replacementLogPath: path.join(os.homedir(), '.cloudcli', 'logs', `server-${SERVER_PORT}.log`),
        shutdown: shutdownServer,
    },
});
console.log('SERVER_PORT from env:', process.env.SERVER_PORT);

const app = express();
const server = http.createServer(app);
const queryClaude = providerRuntimeService.getRunner('claude');
const queryCursor = providerRuntimeService.getRunner('cursor');
const queryCodex = providerRuntimeService.getRunner('codex');
const queryOpenCode = providerRuntimeService.getRunner('opencode');
const gitRoutes = createGitModule({
    queryClaude,
    queryCursor,
});
const agentRoutes = createAgentModule({
    queryClaude,
    queryCursor,
    queryCodex,
    queryOpenCode,
});

// Single WebSocket server that handles chat, shell, and plugin proxy paths.
// A completed run stays subscribable while its session's background work
// (agents, workflows, backgrounded commands) is still reporting through it.
chatRunRegistry.setRetentionGuard((sessionId) => providerRuntimeService.hasBackgroundWork(sessionId));
// Archiving a session with `stopProcesses` stops the runs and shell ptys the websocket layer owns.
sessionsService.setAppSessionProcessStopper((sessionId) => stopAppSessionProcesses(sessionId, providerRuntimeService));

createWebSocketServer(server, {
    verifyClient: {
        isPlatform: IS_PLATFORM,
        authenticateWebSocket,
    },
    chat: {
        runtime: providerRuntimeService,
    },
    shell: {
        resolveProviderSessionId: (sessionId, provider) => {
            const dbSession = sessionsDb.getSessionById(sessionId);
            if (dbSession) {
                return dbSession.provider_session_id ?? null;
            }

            return null;
        },
    },
    getPluginPort,
});

app.use(cors({ exposedHeaders: ['X-Refreshed-Token', 'X-Auth-Error'] }));

function createBodyParsers(limit: string) {
    return [
        express.json({
            limit,
            type: (req) => {
                // Skip multipart/form-data requests (for file uploads like images)
                const contentType = req.headers['content-type'] || '';
                if (contentType.includes('multipart/form-data')) {
                    return false;
                }
                return contentType.includes('json');
            }
        }),
        express.urlencoded({ limit, extended: true }),
    ];
}

// Bodies are parsed only after a route's auth check, so an unauthenticated
// client cannot make the server buffer and parse a 50 MB payload. Routes that
// check credentials themselves get a small cap instead.
const parseAuthenticatedBody = createBodyParsers('50mb');
const parsePublicBody = createBodyParsers('1mb');

// Public health check endpoint (no authentication required)
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        startedAt: SERVER_STARTED_AT,
        installMode,
        version: RUNNING_VERSION
    });
});

// Optional API key validation (if configured)
app.use('/api', validateApiKey);

// Authentication routes (public)
app.use('/api/auth', parsePublicBody, authRoutes);

// File Tree API Routes (protected)
app.use('/api/file-tree', authenticateToken, parseAuthenticatedBody, fileTreeRoutes);

// C# semantic coloring, go to definition and find references for the code editor, served by Roslyn
app.use('/api/csharp-language', authenticateToken, parseAuthenticatedBody, csharpLanguageRoutes);

// Projects API Routes (protected)
app.use('/api/projects', authenticateToken, parseAuthenticatedBody, projectModuleRoutes);

// Chat attachment upload/serving (global ~/.cloudcli/assets store, protected)
app.use('/api/assets', authenticateToken, parseAuthenticatedBody, assetsRoutes);

// Git API Routes (protected)
app.use('/api/git', authenticateToken, parseAuthenticatedBody, gitRoutes);

// Git worktree management (protected)
app.use('/api/worktrees', authenticateToken, parseAuthenticatedBody, worktreesRoutes);

// Lockstep groups, group worktrees and the worktrees each chat has claimed (protected)
app.use('/api/worktree-claims', authenticateToken, parseAuthenticatedBody, worktreeClaimsRoutes);

// The task list a chat keeps through the CLI's task tools (protected)
app.use('/api/session-tasks', authenticateToken, parseAuthenticatedBody, sessionTasksRoutes);
app.use('/api/session-branches', authenticateToken, parseAuthenticatedBody, sessionBranchesRoutes);

// Review comment threads on plans (and later files)
app.use('/api/comments', authenticateToken, parseAuthenticatedBody, commentsRoutes);

// TaskMaster API Routes (protected)
app.use('/api/taskmaster', authenticateToken, parseAuthenticatedBody, taskmasterRoutes);

// Commands API Routes (protected)
app.use('/api/commands', authenticateToken, parseAuthenticatedBody, commandsRoutes);

// Settings API Routes (protected)
app.use('/api/settings', authenticateToken, parseAuthenticatedBody, settingsRoutes);

app.use('/api/system', authenticateToken, parseAuthenticatedBody, systemRoutes);

app.use('/api/notifications', authenticateToken, parseAuthenticatedBody, notificationRoutes);

// User API Routes (protected)
app.use('/api/user', authenticateToken, parseAuthenticatedBody, userRoutes);

// Plugins API Routes (protected)
app.use('/api/plugins', authenticateToken, parseAuthenticatedBody, pluginsRoutes);

// Browser MCP bridge API (local token protected)
app.use('/api/browser-use-mcp', parsePublicBody, browserUseMcpRoutes);

// Browser API Routes (protected)
app.use('/api/browser-use', authenticateToken, parseAuthenticatedBody, browserUseRoutes);

// Chat tools MCP bridge (local token protected) and its settings (protected)
app.use('/api/chat-tools-mcp', parsePublicBody, chatToolsMcpRoutes);
app.use('/api/chat-tools', authenticateToken, parseAuthenticatedBody, chatToolsRoutes);

// Unified provider MCP routes (protected)
app.use('/api/providers', authenticateToken, parseAuthenticatedBody, providerRoutes);
app.use('/api/scheduled-messages', authenticateToken, parseAuthenticatedBody, scheduledMessagesRoutes);
app.use('/api/cache-keepalive', authenticateToken, parseAuthenticatedBody, cacheKeepaliveRoutes);

// Agent API Routes (uses API key authentication)
app.use('/api/agent', parsePublicBody, agentRoutes);

app.use('/api/voice', authenticateToken, parseAuthenticatedBody, voiceRoutes);

app.use('/api/usage', authenticateToken, parseAuthenticatedBody, usageRoutes);

// INVERT_APP_ICON=true swaps in the colour-inverted favicon and app icons, so two instances on one taskbar can be told apart
if (process.env.INVERT_APP_ICON === 'true') {
    app.use(express.static(path.join(APP_ROOT, 'public', 'inverted')));
}

// Serve public files (like api-docs.html)
app.use(express.static(path.join(APP_ROOT, 'public')));

// Static files served after API routes
// Add cache control: HTML files should not be cached, but assets can be cached
app.use(express.static(path.join(APP_ROOT, 'dist'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            // Prevent HTML caching to avoid service worker issues after builds
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        } else if (filePath.match(/\.(js|css|woff2?|ttf|eot|svg|png|jpg|jpeg|gif|ico)$/)) {
            // Cache static assets for 1 year (they have hashed names)
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}));

// API Routes (protected)
// /api/config endpoint removed - no longer needed
// Frontend now uses window.location for WebSocket URLs

// Chat uploads live under /api/assets (server/modules/assets), which stores
// images and general files in the global ~/.cloudcli/assets folder.

// Serve React app for all other routes (excluding static files)
app.get('*', (req, res) => {
    // Skip requests for static assets (files with extensions)
    if (path.extname(req.path)) {
        return res.status(404).send('Not found');
    }

    // Only serve index.html for HTML routes, not for static assets
    // Static assets should already be handled by express.static middleware above
    const indexPath = path.join(APP_ROOT, 'dist', 'index.html');

    // Check if dist/index.html exists (production build available)
    if (fs.existsSync(indexPath)) {
        // Set no-cache headers for HTML to prevent service worker issues
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(indexPath);
    } else {
        // In development, redirect to Vite dev server only if dist doesn't exist
        const redirectHost = getConnectableHost(req.hostname);
        res.redirect(`${req.protocol}://${redirectHost}:${VITE_PORT}`);
    }
});

// global error middleware must be last
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
  }

  // body-parser rejects oversized or malformed bodies with a client-safe http-error.
  if (
    typeof err === 'object' && err !== null
    && 'expose' in err && err.expose === true
    && 'status' in err && typeof err.status === 'number' && err.status >= 400 && err.status < 500
    && 'type' in err && typeof err.type === 'string'
  ) {
    return res.status(err.status).json({
      success: false,
      error: {
        code: err.type === 'entity.too.large' ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST_BODY',
        message: err.type === 'entity.too.large' ? 'Request body is too large' : 'Request body could not be parsed',
      },
    });
  }

  console.error(err);

  return res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    },
  });
});

function getErrorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null || !('code' in error)) {
        return undefined;
    }
    return String(error.code);
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function writeLocalServerMarker() {
    const marker = {
        pid: process.pid,
        host: HOST,
        port: Number.parseInt(String(SERVER_PORT), 10),
        url: `http://${DISPLAY_HOST}:${SERVER_PORT}`,
        installMode,
        appRoot: APP_ROOT,
        updatedAt: new Date().toISOString(),
    };

    await fsPromises.mkdir(path.dirname(LOCAL_SERVER_MARKER_PATH), { recursive: true });
    await fsPromises.writeFile(LOCAL_SERVER_MARKER_PATH, JSON.stringify(marker, null, 2), 'utf8');
}

async function removeLocalServerMarker() {
    try {
        const raw = await fsPromises.readFile(LOCAL_SERVER_MARKER_PATH, 'utf8');
        const marker = JSON.parse(raw);
        if (marker.pid && marker.pid !== process.pid) return;
    } catch (error) {
        if (getErrorCode(error) === 'ENOENT') return;
    }

    try {
        await fsPromises.unlink(LOCAL_SERVER_MARKER_PATH);
    } catch (error) {
        if (getErrorCode(error) !== 'ENOENT') {
            console.warn('[WARN] Could not remove local server marker:', getErrorMessage(error));
        }
    }
}

function listenOnce(): Promise<void> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(SERVER_PORT, HOST, () => {
            server.off('error', reject);
            resolve();
        });
    });
}

// A replacement spawned by a restart starts while the old process is still shutting down and holding the port.
const REPLACEMENT_LISTEN_TIMEOUT_MS = 30_000;
const REPLACEMENT_LISTEN_RETRY_MS = 250;
const CHAT_SEARCH_WARMUP_DELAY_MS = 10_000;

async function listen(): Promise<void> {
    const deadline = Date.now() + REPLACEMENT_LISTEN_TIMEOUT_MS;
    for (;;) {
        try {
            await listenOnce();
            return;
        } catch (error) {
            if (REPLACES_PID === null || getErrorCode(error) !== 'EADDRINUSE' || Date.now() >= deadline) throw error;
            await new Promise((resolve) => setTimeout(resolve, REPLACEMENT_LISTEN_RETRY_MS));
        }
    }
}

// Ends the process after closing what would outlive it: session CLI processes, browser sessions, plugins, the marker.
// Runs on SIGTERM/SIGINT and on a restart from the UI.
async function shutdownServer(): Promise<void> {
    server.close();
    await closeSessionsWatcher();
    closeScheduledMessageDispatcher();
    closeLimitContinue();
    closeCacheKeepalive();
    claudeAccounts.stop();
    workdayPing.stop();
    // Session CLI processes (and their MCP servers) live as long as their
    // chat is open, so they would outlive the server without this.
    try {
        providerRuntimeService.closeAll();
    } catch (err) {
        console.error('[Providers] Error closing session processes during shutdown:', getErrorMessage(err));
    }
    try {
        await browserUseService.stopAllSessions();
    } catch (err) {
        console.error('[Browser] Error stopping sessions during shutdown:', getErrorMessage(err));
    }
    try {
        await stopAllPlugins();
    } catch (err) {
        console.error('[Plugins] Error stopping plugins during shutdown:', getErrorMessage(err));
    }
    try {
        await removeLocalServerMarker();
    } catch (err) {
        console.error('[Local Server] Error removing server marker during shutdown:', getErrorMessage(err));
    }
    process.exit(0);
}

// Initialize database and start server
async function startServer() {
    try {
        // Initialize authentication database
        await initializeDatabase();
        // Background, so reading large transcripts never delays startup.
        importProjectFoldersFromClaudeTranscripts().catch((error: unknown) => {
            console.error('[projects] Project folder import failed:', getErrorMessage(error));
        });

        // Configure Web Push (VAPID keys)
        configureWebPush();

        // Check if running in production mode (dist folder exists)
        const distIndexPath = path.join(APP_ROOT, 'dist', 'index.html');
        const isProduction = fs.existsSync(distIndexPath);

        // Log Claude implementation mode
        console.log(`${terminalTextStyles.info('[INFO]')} Using Claude Agents SDK for Claude integration`);
        console.log('');

        if (isProduction) {
            console.log(`${terminalTextStyles.info('[INFO]')} To run in production mode, go to http://${DISPLAY_HOST}:${SERVER_PORT}`);
        }

        console.log(`${terminalTextStyles.info('[INFO]')} To run in development mode with hot-module replacement, go to http://${DISPLAY_HOST}:${VITE_PORT}`);
   
        if (REPLACES_PID !== null) {
            console.log(`${terminalTextStyles.info('[INFO]')} Replacing server process ${REPLACES_PID}; waiting for it to release port ${SERVER_PORT}`);
        }
        await listen();
        // After startup has settled, so reading every transcript never competes with the first page loads.
        setTimeout(() => {
            warmChatSearchIndex().catch((error: unknown) => {
                console.error('[chat-search] Index warm-up failed:', getErrorMessage(error));
            });
        }, CHAT_SEARCH_WARMUP_DELAY_MS);
        const appInstallPath = APP_ROOT;
        await writeLocalServerMarker().catch((error) => {
            console.warn('[WARN] Could not write local server marker:', error.message);
        });

        console.log('');
        console.log(terminalTextStyles.dim('═'.repeat(63)));
        console.log(`  ${terminalTextStyles.bright('CloudCLI Server - Ready')}`);
        console.log(terminalTextStyles.dim('═'.repeat(63)));
        console.log('');
        console.log(`${terminalTextStyles.info('[INFO]')} Server URL:  ${terminalTextStyles.bright('http://' + DISPLAY_HOST + ':' + SERVER_PORT)}`);
        console.log(`${terminalTextStyles.info('[INFO]')} Installed at: ${terminalTextStyles.dim(appInstallPath)}`);
        console.log(`${terminalTextStyles.tip('[TIP]')}  Run "cloudcli status" for full configuration details`);
        console.log('');

        // Start watching the projects folder for changes
        await initializeSessionsWatcher();
        // Sends anything that came due while the server was not running,
        // then keeps polling.
        initializeScheduledMessageDispatcher(providerRuntimeService);
        initializeLimitContinue(providerRuntimeService);
        initializeCacheKeepalive(providerRuntimeService);
        claudeAccounts.start();
        workdayPing.start();

        // Start server-side plugin processes for enabled plugins
        startEnabledPluginServers().catch(err => {
            console.error('[Plugins] Error during startup:', err.message);
        });

        chatToolsService.ensureMcpRegistered().catch((error: unknown) => {
            console.error('[ChatTools] Could not register the cloudcli-chat MCP server:', getErrorMessage(error));
        });

        process.on('SIGTERM', () => void shutdownServer());
        process.on('SIGINT', () => void shutdownServer());
    } catch (error) {
        console.error('[ERROR] Failed to start server:', error);
        process.exit(1);
    }
}

startServer();

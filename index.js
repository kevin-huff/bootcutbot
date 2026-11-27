process.on('unhandledRejection', (reason, promise) => {
  console.error('🔥 UNHANDLED PROMISE REJECTION:', reason);
});

import express from 'express';
import http from 'http';
import path from 'path';
import { execSync } from 'child_process';
import { Server } from 'socket.io';
import basicAuth from 'express-basic-auth';
import dotenv from 'dotenv';
import { io as ioClient } from 'socket.io-client';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import routes from './routes.js';
import { initializeSocketHandlers, handleSubathonAddTime } from './socketHandlers.js';
import {
  initializeTormentMeter,
  recordContribution as recordTormentContribution,
  shutdownTormentMeter
} from './tormentMeterService.js';
import { initializeEventSub } from './eventSub.js';
import { initializeBotCommands } from './botCommands.js';
import { installSocketAuth } from './lib/socketAuth.js';
import { pool, query } from './lib/db.js';
import { createHealthRouter } from './routes/health.js';
import { createShutdown, closeSocketServer } from './lib/shutdown.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

dotenv.config();

const app = express();
global.app = app; // Make app available globally for EventSub
const port = 3000;
const server = http.createServer(app);
const io = new Server(server);
// Gate mutating Socket.IO events behind admin auth. Must run before any
// connection handlers register (installs io.use + a per-socket event guard).
installSocketAuth(io);
let eventSubClient;
let streamlabsSocket;

initializeTormentMeter(io).catch(error => {
  console.error('Failed to initialize Torment Meter:', error);
});

// Initialize Streamlabs Socket
if (process.env.streamlabs_socket_token) {
  streamlabsSocket = ioClient(`https://sockets.streamlabs.com?token=${process.env.streamlabs_socket_token}`, {
    transports: ['websocket']
  });

  streamlabsSocket.on('connect', () => {
    console.log('Connected to Streamlabs websocket');
  });

  streamlabsSocket.on('event', async (eventData) => {
    if (eventData.type === 'donation') {
      const amount = parseFloat(eventData.message[0].amount);
      if (!isNaN(amount)) {
        // Add 1 minute per dollar
        const minutes = Math.floor(amount);
        if (minutes > 0) {
          const socketHandlers = app.get('socketHandlers');
          if (socketHandlers && socketHandlers.handleSubathonAddTime) {
            await socketHandlers.handleSubathonAddTime(minutes * 60, `donation_$${amount}`, io);
          } else {
            console.error('Socket handlers not found for Streamlabs donation');
          }
        }
        const messageText = String(eventData.message?.[0]?.message || '').toLowerCase();
        if (!messageText.includes('merch')) {
          try {
            await recordTormentContribution({
              amountCents: Math.round(amount * 100),
              source: 'streamlabs_donation',
              metadata: {
                name: eventData.message?.[0]?.name || null,
                message: eventData.message?.[0]?.message || null
              }
            });
          } catch (error) {
            console.error('Failed to record torment meter contribution from Streamlabs donation:', error);
          }
        }
      }
    }
  });

  streamlabsSocket.on('disconnect', () => {
    console.log('Disconnected from Streamlabs websocket');
  });
}

// Make io available to routes
app.set('io', io);

function resolveBuildVersion() {
  const envSha =
    process.env.RAILWAY_GIT_COMMIT_SHA ||
    process.env.RAILWAY_DEPLOYMENT_ID ||
    process.env.BUILD_VERSION;
  if (envSha) return String(envSha).slice(0, 12);
  try {
    return execSync('git rev-parse --short HEAD', { cwd: __dirname }).toString().trim();
  } catch {
    return Date.now().toString(36);
  }
}
app.locals.BUILD_VERSION = resolveBuildVersion();
console.log(`Build version: ${app.locals.BUILD_VERSION}`);

app.use(createHealthRouter({ query }));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1d" }));
app.set("view engine", "ejs");

// Initialize Routes
app.use("/", routes);

// Basic Auth Middleware
app.use(
  basicAuth({
    users: { [process.env.web_user]: process.env.web_pass },
    challenge: true,
  })
);

// Initialize Socket Handlers
// Store socket handlers for use by other parts of the app
app.set('socketHandlers', { handleSubathonAddTime });
initializeSocketHandlers(io);

// Initialize EventSub and Bot
async function initialize() {
  // Verify required EventSub environment variables
  const requiredEnvVars = {
    development: ['EVENTSUB_CLIENT_ID', 'EVENTSUB_CLIENT_SECRET', 'TEST_CHANNEL_ID'],
    production: ['EVENTSUB_CLIENT_ID', 'EVENTSUB_CLIENT_SECRET', 'TWITCH_CHANNEL_ID']
  };

  const currentEnv = process.env.NODE_ENV || 'production';
  const missingVars = requiredEnvVars[currentEnv].filter(varName => !process.env[varName]);

  if (missingVars.length > 0) {
    console.error(`Missing required environment variables for ${currentEnv} mode:`, missingVars);
    console.error('EventSub initialization skipped');
  } else {
    try {
      eventSubClient = await initializeEventSub(io);

      if (eventSubClient?.needsAuth) {
        console.log('Twitch authentication required. Please visit https://leantube.org/auth/ to authenticate.');
      } else if (eventSubClient?.warning === 'eventsub_disabled') {
        console.warn('⚠️ EventSub was disabled due to connection issues. Bot is running in degraded mode.');
      } else if (eventSubClient) {
        console.log('EventSub initialized successfully');
        app.set('eventSubClient', eventSubClient);
      } else {
        console.warn('⚠️ EventSub not initialized. Some features may not work.');
      }

    } catch (error) {
      console.error('Failed to initialize EventSub:', error);
    }
  }

  // Ensure bot is connected
  initializeBotCommands(io);
}

// Start server and initialize services
server.listen(port, () => {
  console.log(`Listening on *:${port}`);
  initialize().catch(error => {
    console.error('Failed to initialize services:', error);
  });
});

// Handle process termination
const shutdown = createShutdown({
  steps: [
    {
      name: 'eventsub',
      run: async () => {
        const listener = app.get('eventSubClient') ?? eventSubClient;
        if (typeof listener?.stop === 'function') await listener.stop();
      },
    },
    { name: 'streamlabs', run: () => { if (streamlabsSocket) streamlabsSocket.disconnect(); } },
    { name: 'torment-meter', run: () => shutdownTormentMeter() },
    { name: 'http', run: () => closeSocketServer(io) },
    { name: 'db-pool', run: () => pool.end() },
  ],
});
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

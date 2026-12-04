const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env'), quiet: true });
require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
const { parseArgs } = require('node:util');
const WebSocket = require('ws');
const { decodeServerMessage } = require('./encoding');
const { logMessage } = require('./services/message-logger');
const { createIncomingMessageHandler } = require('./services/incoming-message-handlers');
const { createMessageSender } = require('./services/outgoing-message-sender');
const { getStrategyFactory, getStrategyNames } = require('./strategies');
const { PHASE } = require('./strategies/bazaar/constants');

const USAGE = 'Usage: npm start -- --strategy <name> [--exit-on-finish]';
// Time allowed for the agent worker to stop after the run ends.
const EXIT_GRACE_MS = 15000;

let createStrategy;
let exitOnFinish;
try {
  const { values } = parseArgs({
    options: {
      strategy: { type: 'string' },
      'exit-on-finish': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(`${USAGE}\nAvailable strategies: ${getStrategyNames().join(', ')}`);
    console.log('--exit-on-finish (or BAZAAR_EXIT_ON_FINISH=1) disconnects and exits when the run ends.');
    process.exit(0);
  }
  createStrategy = getStrategyFactory(values.strategy);
  exitOnFinish = Boolean(values['exit-on-finish']) || process.env.BAZAAR_EXIT_ON_FINISH === '1';
} catch (error) {
  console.error(error.message);
  console.error(USAGE);
  process.exit(1);
}



// A full URL takes precedence and preserves an explicitly supplied wss:// scheme.
const endpoint = process.env.BAZAAR_WS_URL
  || `ws://${process.env.BAZAAR_HOST || '127.0.0.1'}:${process.env.BAZAAR_PORT || '3001'}/ws`;
const endpointUrl = new URL(endpoint);
if (!['ws:', 'wss:'].includes(endpointUrl.protocol)) {
  throw new Error('BAZAAR_WS_URL must use ws:// or wss://');
}

let accessToken = process.env.BAZAAR_ACCESS_TOKEN;
if (!accessToken) {
  const credentialsPath = path.resolve(__dirname, '../validation-credentials.json');
  const credentials = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
  const stationId = process.env.BAZAAR_STATION_ID || 'P01';
  const player = credentials.players.find(({ station_id }) => station_id === stationId);

  if (!player || !player.token) {
    throw new Error(`Set BAZAAR_ACCESS_TOKEN or provide credentials for station ${stationId}`);
  }
  accessToken = player.token;
}

const requestedProtocol = 'bazaar.protobuf.v2';
const socket = new WebSocket(endpoint, requestedProtocol, {
  headers: {
    Authorization: `Bearer ${accessToken}`,
  },
});
const sendClientMessage = createMessageSender(socket);
const strategy = createStrategy({
  sendClientMessage,
  closeConnection: () => socket.close(),
});
const handleIncomingMessage = createIncomingMessageHandler(strategy);

socket.on('open', () => {
  if (socket.protocol !== requestedProtocol) {
    socket.close();
    throw new Error(
      `Server selected unexpected WebSocket protocol: ${socket.protocol || '(none)'}`,
    );
  }

  console.log(`Connected to ${endpoint} with subprotocol ${socket.protocol}`);
});

socket.on('message', (data, isBinary) => {
  if (!isBinary) {
    logMessage('incoming', null, { data, isBinary, error: 'Expected a binary protobuf message' });
    return;
  }

  let message;
  try {
    message = decodeServerMessage(data);
  } catch (error) {
    logMessage('incoming', null, { data, isBinary, error: `Failed to decode server message: ${error.message}` });
    return;
  }

  logMessage('incoming', message, { data, isBinary });

  try {
    handleIncomingMessage(message);
  } catch (error) {
    console.error(`Failed to handle incoming message: ${error.message}`);
  }

  // The strategy has recorded the final state, so the report is complete.
  const phase = message.state?.phase;
  if (exitOnFinish && (phase === PHASE.FINISHED || phase === PHASE.ABORTED)) {
    finishRun(phase === PHASE.FINISHED ? 'finished' : 'aborted');
  }
});

let runEnded = false;
function finishRun(how) {
  if (runEnded) return;
  runEnded = true;
  console.log(`Run ${how}; disconnecting.`);
  shutdown();
  // Exit normally once the socket and agent worker close; force it if they hang.
  setTimeout(() => process.exit(0), EXIT_GRACE_MS).unref();
}

socket.on('error', (error) => {
  console.error(`WebSocket error: ${error.message}`);
});

socket.on('close', (code, reason) => {
  strategy.close?.();
  console.log(`Connection closed (${code})${reason.length ? `: ${reason}` : ''}`);
});

function shutdown() {
  strategy.close?.();
  socket.close();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

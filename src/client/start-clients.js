const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { parseArgs } = require('node:util');

let values;
try {
  ({ values } = parseArgs({
    options: {
      count: { type: 'string', short: 'n', default: '3' },
      strategy: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
  }));
} catch (error) {
  console.error(error.message);
  console.error('Usage: npm run start:many -- [--count <number>] --strategy <name>');
  process.exit(1);
}

if (values.help) {
  console.log('Usage: npm run start:many -- [--count <number>] --strategy <name>');
  console.log('Starts one client per station using ../validation-credentials.json.');
  process.exit(0);
}

const count = Number(values.count);
if (!Number.isInteger(count) || count < 1) {
  console.error('Client count must be a positive integer.');
  process.exit(1);
}

let players;
try {
  const credentialsPath = path.resolve(__dirname, '../validation-credentials.json');
  ({ players } = JSON.parse(fs.readFileSync(credentialsPath, 'utf8')));
} catch (error) {
  console.error(`Could not load ../validation-credentials.json: ${error.message}`);
  process.exit(1);
}

if (!Array.isArray(players)) {
  console.error('../validation-credentials.json must contain a players array.');
  process.exit(1);
}

const selectedPlayers = players
  .filter(player => player && /^P\d+$/.test(player.station_id) && player.token)
  .sort((a, b) => Number(a.station_id.slice(1)) - Number(b.station_id.slice(1)));

if (selectedPlayers.length < count) {
  console.error(`Requested ${count} clients, but only ${selectedPlayers.length} station credentials are available.`);
  process.exit(1);
}

const clientPath = path.join(__dirname, 'client.js');
const clientArguments = [];
if (values.strategy) {
  clientArguments.push('--strategy', values.strategy);
}

const clients = [];
let shuttingDown = false;
// The server directory lists every configured station, including ones with no
// client; tell each agent which peers can actually respond to offers.
const peerIds = selectedPlayers.slice(0, count).map(player => player.station_id).join(',');

function stopClients(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`Stopping clients (${signal})...`);
  for (const client of clients) {
    if (!client.killed) {
      client.kill(signal);
    }
  }
}

for (let index = 0; index < count; index += 1) {
  const clientNumber = index + 1;
  const player = selectedPlayers[index];
  const client = spawn(process.execPath, [clientPath, ...clientArguments], {
    cwd: __dirname,
    env: {
      ...process.env,
      BAZAAR_STATION_ID: player.station_id,
      BAZAAR_ACCESS_TOKEN: player.token,
      BAZAAR_PEER_IDS: process.env.BAZAAR_PEER_IDS || peerIds,
    },
    stdio: 'inherit',
  });

  clients.push(client);
  client.on('error', (error) => {
    console.error(`Client ${clientNumber} failed to start: ${error.message}`);
  });
  client.on('exit', (code, signal) => {
    if (!shuttingDown && code !== 0) {
      console.error(`Client ${clientNumber} exited with ${signal || `code ${code}`}.`);
    }
  });
}

process.on('SIGINT', () => stopClients('SIGINT'));
process.on('SIGTERM', () => stopClients('SIGTERM'));

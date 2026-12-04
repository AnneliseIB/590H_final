const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { parseArgs } = require('node:util');
const { getStrategyNames } = require('./strategies');
const {
  appendManifest, buildSchedule, isFreshWorld, judgeGame, readManifest, remainingSlots,
} = require('./experiment/plan');

const USAGE = `Usage: npm run experiment -- --repeats <n> [options]

Plays every condition --repeats times against a running test server, one game
at a time in rotating order, and records each game in a manifest. Start the
server first with --repeat-runs, for example:

  cd ../../../spaceport_test_server
  uv run python -m spaceport_test_server.demo_server --scenario <file> --repeat-runs

Options:
  --conditions <a,b>     strategies to compare (default aibowers-agent,tom-agent)
  --repeats <n>          games per condition (required)
  --experiment-id <id>   names the experiment; rerun with the same id to resume
  --count <n>            clients per game (default: every station in the credentials)
  --credentials <file>   the server's credentials file
                         (default ../../../spaceport_test_server/hivemind-credentials.json)
  --game-timeout <min>   minutes before an unfinished game is stopped (default 30)
  --ready-timeout <s>    seconds to wait for the server's next world (default 120)
  --dry-run              print the schedule and exit

Games that end 'ok' are skipped on resume; failed, invalid or timed-out games
are played again. The manifest and each game's client output go to
<report dir>/experiments/<id>/, where the report dir is BAZAAR_AGENT_REPORT_DIR
or logs/.
The run uses live model requests: each game makes one per station decision.`;

const DEFAULT_CREDENTIALS = path.resolve(__dirname, '../../../spaceport_test_server/hivemind-credentials.json');
const REPORT_DIRECTORY = path.resolve(process.env.BAZAAR_AGENT_REPORT_DIR || path.join(__dirname, 'logs'));
const POLL_MS = 500;
const STOP_GRACE_MS = 20000;

// The launcher of the game in progress, so a second Ctrl-C can stop it.
let currentLauncher;

function fail(message) {
  console.error(message);
  console.error('Run with --help for usage.');
  process.exit(1);
}

function parseOptions() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        conditions: { type: 'string', default: 'aibowers-agent,tom-agent' },
        repeats: { type: 'string' },
        'experiment-id': { type: 'string' },
        count: { type: 'string' },
        credentials: { type: 'string', default: DEFAULT_CREDENTIALS },
        'game-timeout': { type: 'string', default: '30' },
        'ready-timeout': { type: 'string', default: '120' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
    }));
  } catch (error) {
    fail(error.message);
  }
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const conditions = [...new Set(values.conditions.split(',').map(name => name.trim()).filter(Boolean))];
  const known = getStrategyNames();
  const unknown = conditions.filter(name => !known.includes(name));
  if (!conditions.length || unknown.length) {
    fail(`Unknown condition ${unknown.join(', ') || '(none)'}. Available: ${known.join(', ')}`);
  }
  const positive = (name, text) => {
    const number = Number(text);
    if (!Number.isFinite(number) || number <= 0) fail(`--${name} must be a positive number.`);
    return number;
  };
  const repeats = positive('repeats', values.repeats);
  if (!Number.isInteger(repeats)) fail('--repeats must be a whole number.');
  const count = values.count === undefined ? undefined : positive('count', values.count);
  if (count !== undefined && !Number.isInteger(count)) fail('--count must be a whole number.');
  const experimentId = values['experiment-id']
    || `exp-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}`;
  if (!/^[A-Za-z0-9_.-]+$/.test(experimentId)) fail('--experiment-id may use letters, digits, ".", "_" and "-".');

  return {
    conditions,
    repeats,
    count,
    experimentId,
    credentialsPath: path.resolve(values.credentials),
    gameTimeoutMs: positive('game-timeout', values['game-timeout']) * 60000,
    readyTimeoutMs: positive('ready-timeout', values['ready-timeout']) * 1000,
    dryRun: Boolean(values['dry-run']),
  };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function readCredentials(credentialsPath) {
  try {
    return JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Wait for a world no game has used yet, and return its credentials. */
async function waitForFreshWorld(credentialsPath, usedRunIds, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let warned = false;
  for (;;) {
    const credentials = readCredentials(credentialsPath);
    if (credentials && isFreshWorld(credentials, usedRunIds)) return credentials;
    if (Date.now() >= deadline) {
      throw new Error(`No fresh world appeared in ${credentialsPath} within ${timeoutMs / 1000} s. `
        + 'Is the test server running with --repeat-runs?');
    }
    if (!warned) {
      console.log('Waiting for the server to create a fresh world...');
      warned = true;
    }
    await sleep(POLL_MS);
  }
}

/** Play one game with the launcher; resolves to its exit code and whether it timed out. */
function playGame({ condition, repeat, options, count, logPath }) {
  return new Promise(resolve => {
    const log = fs.openSync(logPath, 'a');
    const env = {
      ...process.env,
      BAZAAR_EXPERIMENT_ID: options.experimentId,
      BAZAAR_EXPERIMENT_REPEAT: String(repeat),
      BAZAAR_CREDENTIALS_FILE: options.credentialsPath,
    };
    // Each condition labels its own report; a label from the shell would hide which ran.
    delete env.BAZAAR_AGENT_LABEL;
    const launcher = spawn(process.execPath, [
      path.join(__dirname, 'start-clients.js'),
      '--count', String(count), '--strategy', condition, '--exit-on-finish',
    ], {
      cwd: __dirname,
      env,
      stdio: ['ignore', log, log],
      // Its own process group: Ctrl-C in the terminal reaches only this runner,
      // which lets the game in progress finish.
      detached: true,
    });
    currentLauncher = launcher;

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      launcher.kill('SIGTERM');
      setTimeout(() => launcher.kill('SIGKILL'), STOP_GRACE_MS).unref();
    }, options.gameTimeoutMs);
    launcher.on('exit', code => {
      currentLauncher = undefined;
      clearTimeout(timer);
      fs.closeSync(log);
      resolve({ exitCode: code, timedOut });
    });
  });
}

function readMetrics(runId) {
  const metricsPath = path.join(REPORT_DIRECTORY, runId, 'metrics.json');
  try {
    return { metricsPath, metrics: JSON.parse(fs.readFileSync(metricsPath, 'utf8')) };
  } catch {
    return { metricsPath, metrics: undefined };
  }
}

async function main() {
  const options = parseOptions();
  // Next to the run reports, so one directory holds a whole experiment's data.
  const experimentDirectory = path.join(REPORT_DIRECTORY, 'experiments', options.experimentId);
  const manifestPath = path.join(experimentDirectory, 'manifest.jsonl');
  const manifest = readManifest(manifestPath);
  const schedule = buildSchedule(options.conditions, options.repeats);
  const slots = remainingSlots(schedule, manifest);

  console.log(`Experiment ${options.experimentId}: ${schedule.length} games, ${slots.length} to play.`);
  if (manifest.length) console.log(`Resuming from ${manifestPath}.`);
  if (options.dryRun) {
    for (const slot of slots) console.log(`  repeat ${slot.repeat}: ${slot.condition}`);
    return;
  }

  let stopping = false;
  process.on('SIGINT', () => {
    if (stopping) {
      currentLauncher?.kill('SIGTERM');
      process.exit(130);
    }
    stopping = true;
    console.log('Stopping after the current game (Ctrl-C again to quit now)...');
  });

  const usedRunIds = new Set(manifest.map(entry => entry.run_id).filter(Boolean));
  let failures = 0;
  for (const [index, slot] of slots.entries()) {
    if (stopping) break;
    const credentials = await waitForFreshWorld(options.credentialsPath, usedRunIds, options.readyTimeoutMs);
    usedRunIds.add(credentials.run_id);
    const count = options.count ?? credentials.players.length;
    const label = `${slot.condition}-r${slot.repeat}`;
    const logPath = path.join(experimentDirectory, `${credentials.run_id}-${label}.log`);
    fs.mkdirSync(experimentDirectory, { recursive: true });
    console.log(`[${index + 1}/${slots.length}] ${label} on ${credentials.run_id} (${count} stations)`);

    const startedAt = new Date().toISOString();
    const { exitCode, timedOut } = await playGame({ ...slot, options, count, logPath });
    const { metricsPath, metrics } = readMetrics(credentials.run_id);
    const { status, problems } = judgeGame({
      exitCode, timedOut, metrics, condition: slot.condition, experimentId: options.experimentId,
    });
    appendManifest(manifestPath, {
      experiment_id: options.experimentId,
      condition: slot.condition,
      repeat: slot.repeat,
      run_id: credentials.run_id,
      rules_version: credentials.rules_version ?? null,
      stations: count,
      started_at: startedAt,
      ended_at: new Date().toISOString(),
      exit_code: exitCode,
      status,
      problems,
      // Relative to the manifest, so the experiment directory can be moved.
      metrics_path: path.relative(experimentDirectory, metricsPath),
      log_path: path.relative(experimentDirectory, logPath),
    });
    if (status !== 'ok') failures += 1;
    console.log(`  ${status}${problems.length ? `: ${problems.join(' ')}` : ''}`);
  }

  const remaining = remainingSlots(schedule, readManifest(manifestPath)).length;
  console.log(`Manifest: ${manifestPath}`);
  console.log(remaining
    ? `${remaining} games still to play; rerun with --experiment-id ${options.experimentId} to resume.`
    : 'Every scheduled game finished ok.');
  process.exitCode = failures || remaining ? 1 : 0;
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});

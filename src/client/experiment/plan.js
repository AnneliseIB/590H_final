const fs = require('node:fs');
const path = require('node:path');

// The parts of an experiment run that need no processes, kept apart so they
// can be tested: the schedule, the manifest, and judging each game.

/**
 * Every condition once per repeat, rotating the order each repeat (AB, BA, AB
 * for two conditions) so drift in model latency or load during a session does
 * not favour whichever condition always runs first.
 */
function buildSchedule(conditions, repeats) {
  const schedule = [];
  for (let repeat = 1; repeat <= repeats; repeat += 1) {
    const shift = (repeat - 1) % conditions.length;
    const order = [...conditions.slice(shift), ...conditions.slice(0, shift)];
    for (const condition of order) schedule.push({ condition, repeat });
  }
  return schedule;
}

function readManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) return [];
  return fs.readFileSync(manifestPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function appendManifest(manifestPath, entry) {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.appendFileSync(manifestPath, `${JSON.stringify(entry)}\n`);
}

/** Schedule slots still to play: those without a game that ended 'ok'. */
function remainingSlots(schedule, manifest) {
  const done = new Set(manifest.filter(entry => entry.status === 'ok')
    .map(entry => `${entry.condition}#${entry.repeat}`));
  return schedule.filter(slot => !done.has(`${slot.condition}#${slot.repeat}`));
}

/**
 * Whether the server's credentials describe a world no game has used yet.
 * Throws when the file comes from a server that does not report its run.
 */
function isFreshWorld(credentials, usedRunIds) {
  if (!credentials || typeof credentials.run_id !== 'string' || typeof credentials.phase !== 'string') {
    throw new Error('The credentials file has no run_id or phase. Start the updated test server '
      + 'with --repeat-runs so it reports each world it creates.');
  }
  return credentials.phase === 'READY' && !usedRunIds.has(credentials.run_id);
}

/**
 * Judge one finished game from the launcher's exit and the run's metrics:
 * 'ok' only when every validity check passed for the expected condition.
 */
function judgeGame({ exitCode, timedOut, metrics, condition, experimentId }) {
  if (timedOut) return { status: 'timeout', problems: ['The game did not finish in time.'] };
  if (!metrics) return { status: 'failed', problems: ['The run wrote no metrics.json.'] };
  const problems = [];
  if (exitCode !== 0) problems.push(`The clients exited with code ${exitCode}.`);
  for (const [check, passed] of Object.entries(metrics.validity || {})) {
    if (!passed) problems.push(`Validity check ${check} failed.`);
  }
  if (!metrics.validity) problems.push('metrics.json has no validity checks.');
  if (JSON.stringify(metrics.agentLabels) !== JSON.stringify([condition])) {
    problems.push(`Expected only ${condition} stations; found ${(metrics.agentLabels || []).join(', ')}.`);
  }
  if (metrics.experiment?.id !== experimentId) problems.push('The run is labelled with another experiment.');
  if (exitCode !== 0) return { status: 'failed', problems };
  return { status: problems.length ? 'invalid' : 'ok', problems };
}

module.exports = {
  appendManifest,
  buildSchedule,
  isFreshWorld,
  judgeGame,
  readManifest,
  remainingSlots,
};

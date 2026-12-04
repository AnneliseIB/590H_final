const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgentRunReportLogger, experimentFromEnv } = require('../../services/agent-run-report');

test('combines client activity and metrics into one escaped HTML report per run', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bazaar-agent-report-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const paths = [];
  const createLogger = () => createAgentRunReportLogger({
    directory,
    writeConsole: line => paths.push(line.slice('Agent run report: '.length)),
  });
  const firstState = {
    runId: 'run/one',
    tick: 2,
    self: { stationId: 'P01' },
    advertisements: { items: [
      { advertisementId: 'ad-1', stationId: 'P01', createdTick: 1 },
    ] },
    transactions: { items: [
      { transactionId: 'tx-1', proposerId: 'P01', recipientId: 'P02', settledTick: 2 },
      { transactionId: 'tx-other', proposerId: 'P02', recipientId: 'P03', settledTick: 0 },
    ] },
  };
  const firstClient = createLogger();
  firstClient.recordSnapshot(firstState);
  firstClient.recordDecision({
    action: 'offer',
    reason: '<script>alert("trade")</script>',
    usage: { inputTokens: 20, outputTokens: 5, cachedTokens: 4 },
    responseTimeMs: 30,
    tick: 2,
  });
  firstClient.recordAttempt('offer');

  const secondClient = createLogger();
  secondClient.recordSnapshot({
    ...firstState,
    self: { stationId: 'P02' },
    tick: 3,
    advertisements: { items: [
      ...firstState.advertisements.items,
      { advertisementId: 'ad-2', stationId: 'P02' },
    ] },
    transactions: { items: [
      ...firstState.transactions.items,
      { transactionId: 'tx-2', proposerId: 'P02', recipientId: 'P01', settledTick: 3 },
    ] },
  });
  secondClient.recordDecision({
    action: 'accept',
    reason: 'The offer gives this client needed food.',
    usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 3 },
    responseTimeMs: 50,
    tick: 3,
  });
  secondClient.recordAttempt('accept');

  const reportPath = paths[0];
  const report = fs.readFileSync(reportPath, 'utf8');
  const runDirectory = path.dirname(reportPath);
  assert.equal(new Set(paths).size, 1, 'all clients update the same HTML file');
  assert.match(reportPath, /run_one[/\\]index\.html$/);
  assert.deepEqual(fs.readdirSync(runDirectory).filter(file => file.endsWith('.html')), ['index.html']);
  assert.match(report, /Total transactions<\/small><div class="value">3/);
  assert.match(report, /Total advertisements<\/small><div class="value">2/);
  assert.match(report, /Clients reporting<\/small><div class="value">2/);
  assert.ok(report.includes('<td>P01</td><td>25 (20 input, 5 output; 4 cached)</td><td>30.0 ms</td><td>1</td><td>2</td>'));
  assert.ok(report.includes('<td>P02</td><td>12 (10 input, 2 output; 3 cached)</td><td>50.0 ms</td><td>1</td><td>3</td>'));
  assert.match(report, /<td>0<\/td><td>0<\/td><td>1<\/td>/);
  assert.match(report, /<td>1<\/td><td>1<\/td><td>0<\/td>/);
  assert.match(report, /<td>3<\/td><td>1<\/td><td>1<\/td>/);
  assert.ok(report.includes('&lt;script&gt;alert(&quot;trade&quot;)&lt;/script&gt;'));
  assert.ok(!report.includes('<script>alert("trade")</script>'));

  const reconnectedClient = createLogger();
  reconnectedClient.recordSnapshot(firstState);
  const updatedReport = fs.readFileSync(reportPath, 'utf8');
  assert.match(updatedReport, /Clients reporting<\/small><div class="value">2/);
  assert.ok(updatedReport.includes('<td>P01</td><td>25 (20 input, 5 output; 4 cached)</td>'));

  firstClient.recordSnapshot({ ...firstState, runId: 'run-two' });
  assert.equal(new Set(paths).size, 2, 'a different run gets a separate report directory');
  assert.ok(fs.existsSync(path.join(directory, 'run-two', 'index.html')));
});

test('reports an entry without a model call and leaves it out of the average', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bazaar-agent-report-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let reportPath;
  const logger = createAgentRunReportLogger({
    directory,
    writeConsole: line => { reportPath = line.slice('Agent run report: '.length); },
  });
  logger.recordSnapshot({ runId: 'run-2', tick: 3, self: { stationId: 'P02' } });
  logger.recordDecision({ action: 'wait', responseTimeMs: 40, tick: 3 });
  logger.recordDecision({ action: 'stopped', reason: 'This station has failed.', tick: 4 });

  const html = fs.readFileSync(reportPath, 'utf8');
  assert.match(html, /<td>stopped<\/td>.*<td>—<\/td>/s);
  assert.match(html, /<td>40\.0 ms<\/td>/);
});

test('records state history, offer outcomes and predictions for agent comparison', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bazaar-agent-report-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let reportPath;
  const logger = createAgentRunReportLogger({
    directory,
    agentLabel: 'tom-agent',
    writeConsole: line => { reportPath = line.slice('Agent run report: '.length); },
  });
  const peerAd = {
    advertisementId: 'ad-p02', stationId: 'P02', status: 1, createdTick: 0,
    selling: { items: [2] }, seeking: { items: [1] },
  };
  const offer = (id, give, status, closedTick) => ({
    offerId: id, proposerId: 'P01', recipientId: 'P02', status, createdTick: 1, expiresTick: 4,
    give, receive: { water: 0, food: 1, components: 0 },
    closedTick: closedTick === undefined ? { null: true } : { value: closedTick },
    transactionId: { null: true },
  });
  const snapshot = (tick, health, water, offers, transactions = []) => ({
    runId: 'run-tom',
    tick,
    rules: { durationTicks: 5, maxHealth: 100 },
    self: {
      stationId: 'P01', health, failedOnce: false, shortageTicks: tick > 1 ? 1 : 0,
      inventory: { water, food: 10, components: 5 },
      lastUnmetUpkeep: { water: 0, food: 0, components: 0 },
      unmetTotal: { water: 0, food: 2, components: 0 },
    },
    advertisements: { items: [peerAd] },
    offers: { items: offers },
    transactions: { items: transactions },
    outcome: { null: true },
  });

  logger.recordSnapshot(snapshot(0, 100, 20, []));
  logger.recordDecision({
    action: 'offer', reason: 'P02 seeks water.', tick: 0, prediction: 0.8,
    beliefs: { P02: 'short on water' },
  });
  logger.recordAttempt('offer', { requestId: 'req-1', prediction: 0.8 });
  logger.recordResult({ requestId: 'req-1', ok: true, code: 1, objectId: { value: 'offer-1' } });
  logger.recordAttempt('offer', { requestId: 'req-2', prediction: 0.6 });
  logger.recordResult({ requestId: 'req-2', ok: true, code: 1, objectId: { value: 'offer-2' } });
  logger.recordAttempt('accept', { requestId: 'req-3' });
  logger.recordResult({ requestId: 'req-3', ok: false, code: 10, objectId: { null: true } });
  logger.recordSnapshot(snapshot(1, 100, 20, [
    offer('offer-1', { water: 2, food: 0, components: 0 }, 1),
    offer('offer-2', { water: 0, food: 0, components: 1 }, 1),
  ]));
  logger.recordSnapshot(snapshot(2, 90, 18, [
    offer('offer-1', { water: 2, food: 0, components: 0 }, 2, 2),
    offer('offer-2', { water: 0, food: 0, components: 1 }, 4, 4),
  ], [{
    transactionId: 'tx-1', offerId: 'offer-1', proposerId: 'P01', recipientId: 'P02', settledTick: 2,
    give: { water: 2, food: 0, components: 0 }, receive: { water: 0, food: 1, components: 0 },
  }]));

  const metrics = JSON.parse(fs.readFileSync(path.join(path.dirname(reportPath), 'metrics.json'), 'utf8'));
  const [station] = metrics.stations;
  assert.deepEqual(metrics.agentLabels, ['tom-agent']);
  assert.deepEqual(metrics.stateHistory.P01.map(entry => [entry.tick, entry.health, entry.inventory.water]),
    [[0, 100, 20], [1, 100, 20], [2, 90, 18]]);
  assert.equal(station.offersProposed, 2);
  assert.equal(station.offerOutcomes.accepted, 1);
  assert.equal(station.offerOutcomes.expired, 1);
  assert.equal(station.offerAcceptanceRate, 0.5);
  assert.equal(station.meanTicksToAcceptance, 1);
  // offer-1 gives the water P02 seeks; offer-2 gives components nobody asked for.
  assert.deepEqual(station.targetedOffers, { proposed: 1, resolved: 1, accepted: 1, rate: 1 });
  assert.deepEqual(station.untargetedOffers, { proposed: 1, resolved: 1, accepted: 0, rate: 0 });
  assert.equal(station.acceptancePredictions.count, 2);
  assert.ok(Math.abs(station.acceptancePredictions.brierScore - (0.04 + 0.36) / 2) < 1e-9);
  assert.equal(station.commandsRejected, 1);
  assert.deepEqual(station.rejectionsByCode, { 'insufficient resources': 1 });
  assert.equal(station.netUnitsGained, -1);
  assert.equal(station.minHealth, 90);
  assert.equal(station.unmetUpkeepUnits, 2);

  const html = fs.readFileSync(reportPath, 'utf8');
  assert.equal((html.match(/<svg class="chart"/g) || []).length, 4, 'trades, offers, inventory and health charts');
  assert.match(html, /aria-label="Successful trades per tick"/);
  assert.match(html, /aria-label="P01 inventory by tick"/);
  assert.match(html, /P\(accept\) 0\.80; \{&quot;P02&quot;:&quot;short on water&quot;\}/);
});

test('labels a run with its experiment, agent configuration and scenario', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bazaar-agent-report-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const experiment = experimentFromEnv({ BAZAAR_EXPERIMENT_ID: 'tom-vs-base', BAZAAR_EXPERIMENT_REPEAT: '3' });
  assert.deepEqual(experiment, { id: 'tom-vs-base', repeat: 3 });
  assert.equal(experimentFromEnv({}), null);

  const agent = { kind: 'tom', model: 'test-deployment', reasoning_effort: 'low',
    instructions_sha256: 'abc', tools_sha256: 'def' };
  const rules = { rulesVersion: 'demo-1+calibration@0123456789ab', durationTicks: 2, tickDurationMs: 5000 };
  const station = (stationId, phase) => ({
    runId: 'run-3', tick: 2, phase, rules, self: { stationId, health: 90 },
  });
  for (const stationId of ['P01', 'P02']) {
    const logger = createAgentRunReportLogger({
      directory, agentLabel: 'tom-agent', experiment, writeConsole() {},
    });
    logger.recordSnapshot(station(stationId, 2));
    logger.recordAgentInfo(agent);
    logger.recordSnapshot({ ...station(stationId, 4), snapshotSequence: 2 });
  }

  const metrics = JSON.parse(fs.readFileSync(path.join(directory, 'run-3', 'metrics.json'), 'utf8'));
  assert.deepEqual(metrics.experiment, experiment);
  assert.equal(metrics.rules.rulesVersion, rules.rulesVersion);
  assert.equal(metrics.rules.tickDurationMs, 5000);
  assert.deepEqual(metrics.stations.map(entry => entry.agent), [agent, agent]);
  assert.deepEqual(metrics.validity, {
    finished: true, sameAgentLabel: true, sameAgentConfig: true, sameExperiment: true,
  });
});

test('marks a run invalid when stations differ in configuration or did not finish', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bazaar-agent-report-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const configs = [{ kind: 'tom', model: 'a' }, { kind: 'tom', model: 'b' }];
  ['P01', 'P02'].forEach((stationId, index) => {
    const logger = createAgentRunReportLogger({ directory, experiment: null, writeConsole() {} });
    logger.recordSnapshot({ runId: 'run-4', tick: 1, phase: index ? 4 : 2, self: { stationId } });
    logger.recordAgentInfo(configs[index]);
  });

  const metrics = JSON.parse(fs.readFileSync(path.join(directory, 'run-4', 'metrics.json'), 'utf8'));
  assert.equal(metrics.validity.finished, false);
  assert.equal(metrics.validity.sameAgentConfig, false);
  assert.equal(metrics.validity.sameAgentLabel, true);
});

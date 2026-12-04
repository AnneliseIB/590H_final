const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { columnChart, legend, lineChart, niceMax, stackedBarChart } = require('./report-charts');
const { PHASE } = require('../strategies/bazaar/constants');

const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));
const LOCK_TIMEOUT_MS = 10000;
const STALE_LOCK_AGE_MS = 120000;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

function safeFilePart(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown';
}

function addActivity(activity, entry) {
  const existing = activity.get(entry.id);
  if (!existing || (entry.exactTick && !existing.exactTick)) {
    activity.set(entry.id, entry);
  }
}

function mergeActivity(existing, incoming) {
  const merged = new Map(existing.map(entry => [entry.id, entry]));
  for (const entry of incoming) addActivity(merged, entry);
  return [...merged.values()];
}

function writeAtomically(filePath, content) {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(temporaryPath);
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') {
        console.error(`Failed to remove temporary agent report file: ${cleanupError.message}`);
      }
    }
    throw error;
  }
}

function withReportLock(directory, callback) {
  const lockPath = path.join(directory, '.report-lock');
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  fs.mkdirSync(directory, { recursive: true });

  while (true) {
    try {
      fs.mkdirSync(lockPath);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const lockAge = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (lockAge > STALE_LOCK_AGE_MS) {
          try {
            fs.rmdirSync(lockPath);
          } catch (removeError) {
            if (removeError.code !== 'ENOENT') throw removeError;
          }
          continue;
        }
      } catch (statError) {
        if (statError.code !== 'ENOENT') throw statError;
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for Bazaar report lock at ${lockPath}.`);
      }
      Atomics.wait(LOCK_WAIT, 0, 0, 10);
    }
  }

  try {
    return callback();
  } finally {
    fs.rmdirSync(lockPath);
  }
}

const RESOURCES = ['water', 'food', 'components'];
const RESOURCE_BY_ID = { 1: 'water', 2: 'food', 3: 'components' };
const OFFER_STATUS = { 1: 'open', 2: 'accepted', 3: 'withdrawn', 4: 'expired', 5: 'ended' };
const OFFER_OUTCOMES = ['accepted', 'expired', 'withdrawn', 'ended', 'open'];
const RESULT_CODES = {
  1: 'ok', 2: 'request ID conflict', 3: 'run not running', 4: 'rate limited',
  5: 'invalid argument', 6: 'not found', 7: 'expired', 8: 'not open', 9: 'limit reached',
  10: 'insufficient resources', 11: 'station failed',
};
const SERIES = {
  water: 'var(--series-1)',
  food: 'var(--series-2)',
  components: 'var(--series-3)',
  health: 'var(--series-7)',
  trades: 'var(--series-1)',
};
const OUTCOME_COLORS = {
  accepted: 'var(--series-1)',
  expired: 'var(--series-2)',
  withdrawn: 'var(--series-3)',
  ended: 'var(--series-4)',
  open: 'var(--neutral)',
};
const MAX_BELIEF_LENGTH = 600;

function bundleOf(value) {
  return Object.fromEntries(RESOURCES.map(name => [name, Number(value?.[name]) || 0]));
}

function bundleTotal(bundle) {
  return RESOURCES.reduce((sum, name) => sum + (bundle?.[name] || 0), 0);
}

function addBundles(target, source) {
  for (const name of RESOURCES) target[name] += source?.[name] || 0;
}

function describeBundle(bundle) {
  return RESOURCES.filter(name => bundle?.[name] > 0)
    .map(name => `${bundle[name]} ${name}`).join(', ') || 'nothing';
}

/** Decoded Nullable* messages look like { value: x } or { null: true }. */
function nullableValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object') return value;
  return value.value ?? null;
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function ratio(numerator, denominator) {
  return denominator ? numerator / denominator : null;
}

function percent(value) {
  return value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`;
}

function fixed(value, digits = 1) {
  return value === null || value === undefined ? '—' : value.toFixed(digits);
}

/**
 * Whether an offer targets the recipient's stated need: it gives at least one
 * resource the recipient advertised seeking. Null when the recipient had no
 * active advertisement seeking anything, so there was nothing to model. This
 * is the behavior a theory-of-mind agent should improve on.
 */
function offerTargeting(offer, advertisements) {
  const ad = advertisements.find(item => item.stationId === offer.recipientId
    && (item.status === undefined || item.status === 1));
  const seeking = (ad?.seeking?.items || []).map(id => RESOURCE_BY_ID[id]);
  if (!seeking.length) return null;
  return seeking.some(name => offer.give?.[name] > 0);
}

/** Keep the most informative view of an offer seen by several snapshots or clients. */
function mergeOffer(existing, incoming) {
  if (!existing) return incoming;
  const merged = { ...existing };
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined && value !== null) merged[key] = value;
  }
  // A closed status is final; a later or other client's "open" view is older news.
  if (existing.status !== 'open' && incoming.status === 'open') {
    merged.status = existing.status;
    merged.closedTick = existing.closedTick;
    merged.transactionId = existing.transactionId;
  }
  return merged;
}

function decisionKind(action) {
  const [first, second] = String(action).split(' ');
  return first === 'blocked' || first === 'stale' ? first : (second ? action : first);
}

function serializeBeliefs(beliefs) {
  if (beliefs === undefined || beliefs === null) return null;
  const text = typeof beliefs === 'string' ? beliefs : JSON.stringify(beliefs);
  return text.length > MAX_BELIEF_LENGTH ? `${text.slice(0, MAX_BELIEF_LENGTH - 3)}...` : text;
}

/**
 * The experiment a run belongs to, from BAZAAR_EXPERIMENT_ID and
 * BAZAAR_EXPERIMENT_REPEAT, so results can be grouped without guessing.
 */
function experimentFromEnv(env = process.env) {
  const id = env.BAZAAR_EXPERIMENT_ID?.trim();
  if (!id) return null;
  const repeat = Number(env.BAZAAR_EXPERIMENT_REPEAT);
  return { id, repeat: Number.isSafeInteger(repeat) ? repeat : null };
}

// Configuration fields that must match for two stations to share a condition.
const AGENT_CONFIG_FIELDS = [
  'kind', 'agent_class', 'model', 'reasoning_effort', 'max_output_tokens',
  'request_timeout_seconds', 'instructions_sha256', 'tools_sha256',
];

function agentConfigKey(agent) {
  return agent ? JSON.stringify(AGENT_CONFIG_FIELDS.map(field => agent[field] ?? null)) : null;
}

function createAgentRunReportLogger({
  directory = process.env.BAZAAR_AGENT_REPORT_DIR || path.resolve(__dirname, '../logs'),
  agentLabel = process.env.BAZAAR_AGENT_LABEL || 'aibowers-agent',
  experiment = experimentFromEnv(),
  writeConsole = line => console.log(line),
} = {}) {
  const reportRoot = path.resolve(directory);
  let report;
  let restored = false;

  function createReport(state) {
    const stationId = state.self?.stationId || 'unknown';
    const runId = String(state.runId);
    const runDirectory = path.join(reportRoot, safeFilePart(runId));
    const clientDirectory = path.join(runDirectory, '.clients');
    return {
      runId,
      stationId,
      agentLabel,
      experiment,
      // The model configuration, reported by the agent with its first decision.
      agent: null,
      runDirectory,
      clientDirectory,
      filePath: path.join(runDirectory, 'index.html'),
      metricsFilePath: path.join(runDirectory, 'metrics.json'),
      clientFilePath: path.join(clientDirectory, `${safeFilePart(stationId)}.json`),
      startedAt: new Date().toISOString(),
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      responseTimeTotalMs: 0,
      responseCount: 0,
      attemptedTransactions: 0,
      rules: {},
      lastTick: undefined,
      final: null,
      stateHistory: new Map(),
      advertisements: new Map(),
      transactions: new Map(),
      offers: new Map(),
      commands: new Map(),
      decisions: [],
    };
  }

  function serializeClientReport() {
    return {
      runId: report.runId,
      stationId: report.stationId,
      agentLabel: report.agentLabel,
      experiment: report.experiment,
      agent: report.agent,
      startedAt: report.startedAt,
      updatedAt: new Date().toISOString(),
      inputTokens: report.inputTokens,
      outputTokens: report.outputTokens,
      cachedTokens: report.cachedTokens,
      responseTimeTotalMs: report.responseTimeTotalMs,
      responseCount: report.responseCount,
      attemptedTransactions: report.attemptedTransactions,
      rules: report.rules,
      final: report.final,
      stateHistory: [...report.stateHistory.values()].sort((left, right) => left.tick - right.tick),
      advertisements: [...report.advertisements.values()],
      transactions: [...report.transactions.values()],
      offers: [...report.offers.values()],
      commands: [...report.commands.values()],
      decisions: report.decisions,
    };
  }

  function restoreClientReport() {
    if (!fs.existsSync(report.clientFilePath)) return;
    const saved = JSON.parse(fs.readFileSync(report.clientFilePath, 'utf8'));
    if (saved.runId !== report.runId || saved.stationId !== report.stationId) return;

    report.startedAt = saved.startedAt;
    report.inputTokens += saved.inputTokens;
    report.outputTokens += saved.outputTokens;
    report.cachedTokens += saved.cachedTokens;
    report.responseTimeTotalMs += saved.responseTimeTotalMs;
    report.responseCount += saved.responseCount;
    report.attemptedTransactions += saved.attemptedTransactions;
    report.rules = { ...saved.rules, ...report.rules };
    report.final ??= saved.final ?? null;
    report.agent ??= saved.agent ?? null;
    report.advertisements = new Map(
      mergeActivity(saved.advertisements || [], [...report.advertisements.values()])
        .map(entry => [entry.id, entry]),
    );
    report.transactions = new Map(
      mergeActivity(saved.transactions || [], [...report.transactions.values()])
        .map(entry => [entry.id, entry]),
    );
    for (const entry of saved.stateHistory || []) {
      if (!report.stateHistory.has(entry.tick)) report.stateHistory.set(entry.tick, entry);
    }
    for (const offer of saved.offers || []) {
      report.offers.set(offer.id, mergeOffer(offer, report.offers.get(offer.id)));
    }
    for (const command of saved.commands || []) {
      if (!report.commands.has(command.requestId)) report.commands.set(command.requestId, command);
    }
    report.decisions = [...saved.decisions, ...report.decisions];
  }

  function stationMetrics(client, offers, transactions) {
    const id = client.stationId;
    const history = client.stateHistory || [];
    const final = client.final || {};
    const proposed = offers.filter(offer => offer.proposerId === id);
    const resolved = proposed.filter(offer => offer.status !== 'open');
    const accepted = proposed.filter(offer => offer.status === 'accepted');
    const outcomes = Object.fromEntries(OFFER_OUTCOMES.map(status => [
      status, proposed.filter(offer => offer.status === status).length,
    ]));
    const acceptanceOf = list => {
      const done = list.filter(offer => offer.status !== 'open');
      return {
        proposed: list.length,
        resolved: done.length,
        accepted: done.filter(offer => offer.status === 'accepted').length,
        rate: ratio(done.filter(offer => offer.status === 'accepted').length, done.length),
      };
    };
    const incoming = offers.filter(offer => offer.recipientId === id);
    const incomingResolved = incoming.filter(offer => offer.status !== 'open');

    const given = bundleOf();
    const received = bundleOf();
    const mine = transactions.filter(tx => tx.proposerId === id || tx.recipientId === id);
    for (const tx of mine) {
      // Transaction bundles use the proposer's perspective.
      if (tx.proposerId === id) {
        addBundles(given, tx.give);
        addBundles(received, tx.receive);
      } else {
        addBundles(given, tx.receive);
        addBundles(received, tx.give);
      }
    }

    const offerById = new Map(offers.map(offer => [offer.id, offer]));
    const predictions = (client.commands || [])
      .filter(command => command.action === 'offer' && Number.isFinite(command.prediction)
        && command.objectId)
      .map(command => ({ prediction: command.prediction, offer: offerById.get(command.objectId) }))
      .filter(({ offer }) => offer && offer.status !== 'open')
      .map(({ prediction, offer }) => ({ prediction, outcome: offer.status === 'accepted' ? 1 : 0 }));

    const commands = client.commands || [];
    const rejected = commands.filter(command => command.ok === false);
    const rejectionsByCode = {};
    for (const command of rejected) {
      rejectionsByCode[command.code] = (rejectionsByCode[command.code] || 0) + 1;
    }
    const decisionsByKind = {};
    for (const decision of client.decisions) {
      const kind = decisionKind(decision.action);
      decisionsByKind[kind] = (decisionsByKind[kind] || 0) + 1;
    }
    const healths = history.map(entry => entry.health).filter(Number.isFinite);
    const tradeCount = mine.length;
    const totalTokens = client.inputTokens + client.outputTokens;

    return {
      stationId: id,
      agentLabel: client.agentLabel || 'unknown',
      agent: client.agent ?? null,
      survived: !(final.failedOnce || final.health === 0),
      firstFailureTick: final.firstFailureTick ?? null,
      lastTick: final.tick ?? null,
      finalHealth: final.health ?? null,
      minHealth: healths.length ? Math.min(...healths) : null,
      meanHealth: mean(healths),
      shortageTicks: final.shortageTicks ?? null,
      fullySuppliedTicks: final.fullySuppliedTicks ?? null,
      longestShortageStreak: final.longestShortageStreak ?? null,
      unmetUpkeepUnits: final.unmetTotal ? bundleTotal(final.unmetTotal) : null,
      finalInventory: final.inventory ?? null,
      importedTotal: final.importedTotal ?? null,
      exportedTotal: final.exportedTotal ?? null,
      trades: tradeCount,
      unitsGiven: given,
      unitsReceived: received,
      netUnitsGained: bundleTotal(received) - bundleTotal(given),
      offersProposed: proposed.length,
      offerOutcomes: outcomes,
      offerAcceptanceRate: ratio(accepted.length, resolved.length),
      meanTicksToAcceptance: mean(accepted
        .filter(offer => Number.isFinite(offer.closedTick) && Number.isFinite(offer.createdTick))
        .map(offer => offer.closedTick - offer.createdTick)),
      targetedOffers: acceptanceOf(proposed.filter(offer => offer.targeted === true)),
      untargetedOffers: acceptanceOf(proposed.filter(offer => offer.targeted === false)),
      offersWithoutRecipientAd: acceptanceOf(proposed.filter(offer => offer.targeted === null
        || offer.targeted === undefined)),
      incomingOffers: incoming.length,
      incomingAccepted: incoming.filter(offer => offer.status === 'accepted').length,
      incomingAcceptanceRate: ratio(
        incomingResolved.filter(offer => offer.status === 'accepted').length,
        incomingResolved.length,
      ),
      acceptancePredictions: {
        count: predictions.length,
        meanPrediction: mean(predictions.map(item => item.prediction)),
        actualRate: mean(predictions.map(item => item.outcome)),
        brierScore: mean(predictions.map(item => (item.prediction - item.outcome) ** 2)),
      },
      commandsSent: commands.length,
      commandsRejected: rejected.length,
      rejectionsByCode,
      decisions: client.decisions.length,
      decisionsByKind,
      totalTokens,
      tokensPerTrade: tradeCount ? totalTokens / tradeCount : null,
    };
  }

  function aggregateReports(clientReports) {
    const advertisements = new Map();
    const transactions = new Map();
    const offers = new Map();
    for (const client of clientReports) {
      for (const advertisement of client.advertisements) addActivity(advertisements, advertisement);
      for (const transaction of client.transactions) addActivity(transactions, transaction);
      for (const offer of client.offers || []) offers.set(offer.id, mergeOffer(offers.get(offer.id), offer));
    }
    const transactionList = [...transactions.values()];
    const offerList = [...offers.values()];

    const ticks = new Map();
    function countAtTick(tick, kind) {
      const key = Number.isSafeInteger(tick) ? tick : 'unknown';
      if (!ticks.has(key)) ticks.set(key, { tick: key, advertisements: 0, transactions: 0 });
      ticks.get(key)[kind] += 1;
    }
    for (const advertisement of advertisements.values()) {
      countAtTick(advertisement.tick, 'advertisements');
    }
    for (const transaction of transactionList) {
      countAtTick(transaction.tick, 'transactions');
    }

    const clients = clientReports.map(client => ({
      ...client,
      totalTokens: client.inputTokens + client.outputTokens,
      averageResponseTime: client.responseCount
        ? client.responseTimeTotalMs / client.responseCount
        : 0,
      successfulTransactions: transactionList.filter(transaction => (
        transaction.proposerId === client.stationId
        || transaction.recipientId === client.stationId
      )).length,
      metrics: stationMetrics(client, offerList, transactionList),
    })).sort((left, right) => left.stationId.localeCompare(right.stationId));
    const decisions = clientReports.flatMap(client => client.decisions.map(decision => ({
      ...decision,
      stationId: client.stationId,
    }))).sort((left, right) => right.timestamp.localeCompare(left.timestamp));
    const updatedAt = clientReports.reduce(
      (latest, client) => client.updatedAt > latest ? client.updatedAt : latest,
      '',
    );
    const rules = Object.assign({}, ...clientReports.map(client => client.rules || {}));
    const seenTicks = clientReports.flatMap(client => (client.stateHistory || []).map(entry => entry.tick));
    const maxTick = Math.max(0, ...seenTicks, ...transactionList.map(tx => tx.tick).filter(Number.isSafeInteger));
    const resolvedOffers = offerList.filter(offer => offer.status !== 'open');
    const outcome = clientReports.map(client => client.final?.outcome).find(Boolean) || null;
    const stationMetricsList = clients.map(client => client.metrics);
    const experiment = clientReports.map(client => client.experiment).find(Boolean) ?? null;
    const agentConfigs = new Set(stationMetricsList.map(metrics => agentConfigKey(metrics.agent)));

    return {
      clients,
      decisions,
      offers: offerList,
      transactions: transactionList,
      rules,
      maxTick,
      ticks: [...ticks.values()].sort((left, right) => {
        if (left.tick === 'unknown') return 1;
        if (right.tick === 'unknown') return -1;
        return left.tick - right.tick;
      }),
      totalAdvertisements: advertisements.size,
      totalTransactions: transactions.size,
      updatedAt,
      metrics: {
        runId: report.runId,
        updatedAt,
        agentLabels: [...new Set(stationMetricsList.map(metrics => metrics.agentLabel))],
        experiment,
        rules,
        // Whether this run can stand for one condition: every station ran the
        // same strategy and model configuration, all in the same experiment,
        // and every station saw the final tick.
        validity: {
          finished: clientReports.length > 0
            && clientReports.every(client => client.final?.phase === PHASE.FINISHED),
          sameAgentLabel: new Set(stationMetricsList.map(metrics => metrics.agentLabel)).size === 1,
          sameAgentConfig: agentConfigs.size === 1 && !agentConfigs.has(null),
          sameExperiment: new Set(clientReports
            .map(client => JSON.stringify(client.experiment ?? null))).size === 1,
        },
        collective: {
          stations: clients.length,
          stationsSurvived: stationMetricsList.filter(metrics => metrics.survived).length,
          collectiveSuccess: outcome?.collectiveSuccess ?? null,
          totalTransactions: transactions.size,
          totalAdvertisements: advertisements.size,
          offersProposed: offerList.length,
          offerAcceptanceRate: ratio(
            resolvedOffers.filter(offer => offer.status === 'accepted').length,
            resolvedOffers.length,
          ),
          meanFinalHealth: mean(stationMetricsList.map(metrics => metrics.finalHealth)
            .filter(Number.isFinite)),
          totalShortageTicks: stationMetricsList
            .reduce((sum, metrics) => sum + (metrics.shortageTicks || 0), 0),
          totalTokens: stationMetricsList.reduce((sum, metrics) => sum + metrics.totalTokens, 0),
        },
        stations: stationMetricsList,
        stateHistory: Object.fromEntries(clients.map(client => [client.stationId, client.stateHistory || []])),
        transactions: transactionList,
        offers: offerList,
      },
    };
  }

  function renderTradesChart(aggregate) {
    const xMax = Math.max(aggregate.maxTick, Number(aggregate.rules.durationTicks) || 0);
    const perTick = new Map();
    for (const tx of aggregate.transactions) {
      if (!Number.isSafeInteger(tx.tick)) continue;
      if (!perTick.has(tx.tick)) perTick.set(tx.tick, []);
      perTick.get(tx.tick).push(tx);
    }
    const bars = [...perTick.entries()].map(([tick, list]) => ({
      x: tick,
      value: list.length,
      title: `Tick ${tick}: ${list.length} trade${list.length === 1 ? '' : 's'}\n${list.map(tx => (
        `${tx.proposerId} gave ${describeBundle(tx.give)} to ${tx.recipientId} for ${describeBundle(tx.receive)}`
      )).join('\n')}`,
    }));
    if (!bars.length) return '<p class="muted">No successful trades yet.</p>';
    return columnChart({ bars, xMax, color: SERIES.trades, label: 'Successful trades per tick' });
  }

  function renderOfferOutcomes(aggregate) {
    const rows = aggregate.clients
      .filter(client => client.metrics.offersProposed > 0)
      .map(client => ({
        label: client.stationId,
        segments: OFFER_OUTCOMES.map(status => ({
          name: status,
          value: client.metrics.offerOutcomes[status],
          color: OUTCOME_COLORS[status],
        })),
      }));
    if (!rows.length) return '<p class="muted">No offers proposed yet.</p>';
    const tableRows = aggregate.clients.map(({ metrics }) => (
      `<tr><td>${escapeHtml(metrics.stationId)}</td><td>${metrics.offersProposed}</td>`
      + OFFER_OUTCOMES.map(status => `<td>${metrics.offerOutcomes[status]}</td>`).join('')
      + `<td>${percent(metrics.offerAcceptanceRate)}</td></tr>`
    )).join('');
    return legend(OFFER_OUTCOMES.map(status => ({ name: status, color: OUTCOME_COLORS[status] })))
      + stackedBarChart({ rows, label: 'Outcomes of offers proposed by each station' })
      + `<details><summary>Table view</summary><div class="table-wrap"><table><thead><tr><th>Station</th>`
      + `<th>Proposed</th>${OFFER_OUTCOMES.map(status => `<th>${status}</th>`).join('')}`
      + `<th>Acceptance rate</th></tr></thead><tbody>${tableRows}</tbody></table></div></details>`;
  }

  function renderStationState(aggregate) {
    const xMax = Math.max(aggregate.maxTick, Number(aggregate.rules.durationTicks) || 0, 1);
    const inventoryMax = niceMax(Math.max(1, ...aggregate.clients.flatMap(client => (
      (client.stateHistory || []).flatMap(entry => RESOURCES.map(name => entry.inventory[name]))
    ))));
    const healthMax = Number(aggregate.rules.maxHealth) || Math.max(1, ...aggregate.clients
      .flatMap(client => (client.stateHistory || []).map(entry => entry.health || 0)));

    const cards = aggregate.clients.map(client => {
      const id = client.stationId;
      const history = client.stateHistory || [];
      if (!history.length) return '';
      const byTick = new Map(history.map(entry => [entry.tick, entry]));
      const trades = aggregate.transactions.filter(tx => (
        (tx.proposerId === id || tx.recipientId === id) && Number.isSafeInteger(tx.tick)));
      const markers = trades.map(tx => {
        const gave = tx.proposerId === id ? tx.give : tx.receive;
        const got = tx.proposerId === id ? tx.receive : tx.give;
        const peer = tx.proposerId === id ? tx.recipientId : tx.proposerId;
        return { x: tx.tick, label: `Tick ${tx.tick}: traded with ${peer}; gave ${describeBundle(gave)}, got ${describeBundle(got)}` };
      });
      const describe = tick => {
        const entry = byTick.get(tick);
        const tradeCount = trades.filter(tx => tx.tick === tick).length;
        return `${id} · tick ${tick}\n`
          + RESOURCES.map(name => `${name}: ${entry.inventory[name]}`).join('\n')
          + `\nhealth: ${entry.health}`
          + (bundleTotal(entry.unmet) ? `\nunmet upkeep: ${describeBundle(entry.unmet)}` : '')
          + (tradeCount ? `\ntrades settled: ${tradeCount}` : '');
      };
      const inventory = lineChart({
        series: RESOURCES.map(name => ({
          name,
          color: SERIES[name],
          points: history.map(entry => ({ x: entry.tick, y: entry.inventory[name] })),
        })),
        xMax,
        yMax: inventoryMax,
        markers,
        describe,
        label: `${id} inventory by tick`,
      });
      const health = lineChart({
        series: [{
          name: 'health',
          color: SERIES.health,
          points: history.filter(entry => Number.isFinite(entry.health))
            .map(entry => ({ x: entry.tick, y: entry.health })),
        }],
        xMax,
        yMax: healthMax,
        describe,
        height: 120,
        label: `${id} health by tick`,
      });
      const rows = history.map(entry => (
        `<tr><td>${entry.tick}</td><td>${entry.health ?? '—'}</td>`
        + RESOURCES.map(name => `<td>${entry.inventory[name]}</td>`).join('')
        + `<td>${escapeHtml(describeBundle(entry.unmet))}</td></tr>`
      )).join('');
      const { metrics } = client;
      return `<div class="station"><h3>${escapeHtml(id)} <small>${escapeHtml(metrics.agentLabel)}`
        + ` · ${metrics.survived ? 'survived' : `failed at tick ${metrics.firstFailureTick ?? '?'}`}`
        + ` · ${metrics.trades} trades</small></h3>`
        + `<p class="chart-title">Inventory</p>${inventory}`
        + `<p class="chart-title">Health</p>${health}`
        + `<details><summary>Table view</summary><div class="table-wrap"><table><thead><tr><th>Tick</th>`
        + `<th>Health</th>${RESOURCES.map(name => `<th>${name}</th>`).join('')}<th>Unmet upkeep</th>`
        + `</tr></thead><tbody>${rows}</tbody></table></div></details></div>`;
    }).join('');
    if (!cards.trim()) return '<p class="muted">No state snapshots recorded yet.</p>';
    return legend([
      ...RESOURCES.map(name => ({ name, color: SERIES[name] })),
      { name: 'health', color: SERIES.health },
      { name: 'trade settled (dots under the inventory axis)', color: 'var(--text-primary)' },
    ]) + `<div class="stations">${cards}</div>`;
  }

  function renderComparisonTable(aggregate) {
    const acceptance = group => (group.resolved
      ? `${percent(group.rate)} <small>(${group.accepted}/${group.resolved})</small>` : '—');
    const rows = aggregate.clients.map(({ metrics }) => (
      `<tr><td>${escapeHtml(metrics.stationId)}</td><td>${escapeHtml(metrics.agentLabel)}</td>`
      + `<td>${metrics.survived ? 'yes' : `no (tick ${metrics.firstFailureTick ?? '?'})`}</td>`
      + `<td>${metrics.finalHealth ?? '—'}</td><td>${metrics.minHealth ?? '—'}</td>`
      + `<td>${metrics.shortageTicks ?? '—'}</td><td>${metrics.unmetUpkeepUnits ?? '—'}</td>`
      + `<td>${metrics.trades}</td><td>${metrics.netUnitsGained}</td>`
      + `<td>${metrics.offersProposed}</td><td>${percent(metrics.offerAcceptanceRate)}</td>`
      + `<td>${acceptance(metrics.targetedOffers)}</td><td>${acceptance(metrics.untargetedOffers)}</td>`
      + `<td>${fixed(metrics.meanTicksToAcceptance)}</td>`
      + `<td>${metrics.incomingAccepted}/${metrics.incomingOffers}</td>`
      + `<td>${metrics.commandsRejected}/${metrics.commandsSent}</td>`
      + `<td>${metrics.acceptancePredictions.count
        ? `${fixed(metrics.acceptancePredictions.brierScore, 3)} <small>(n=${metrics.acceptancePredictions.count})</small>`
        : '—'}</td>`
      + `<td>${metrics.tokensPerTrade === null ? '—' : Math.round(metrics.tokensPerTrade).toLocaleString('en-US')}</td></tr>`
    )).join('');
    return `<div class="table-wrap"><table><thead><tr><th>Station</th><th>Agent</th><th>Survived</th>`
      + '<th>Final health</th><th>Min health</th><th>Shortage ticks</th><th>Unmet upkeep units</th>'
      + '<th>Trades</th><th>Net units gained</th><th>Offers proposed</th><th>Offer acceptance</th>'
      + '<th>Targeted offer acceptance</th><th>Untargeted offer acceptance</th>'
      + '<th>Ticks to acceptance</th><th>Incoming accepted</th><th>Rejected commands</th>'
      + '<th>Prediction Brier score</th><th>Tokens per trade</th></tr></thead>'
      + `<tbody>${rows || '<tr><td colspan="18">No clients recorded yet.</td></tr>'}</tbody></table></div>`;
  }

  function renderHtml(aggregate) {
    const { collective } = aggregate.metrics;
    const tickRows = aggregate.ticks.map(({ tick, advertisements, transactions }) => (
      `<tr><td>${escapeHtml(tick)}</td><td>${advertisements}</td><td>${transactions}</td></tr>`
    )).join('');
    const clientRows = aggregate.clients.map(client => (
      `<tr><td>${escapeHtml(client.stationId)}</td>`
      + `<td>${client.totalTokens} (${client.inputTokens} input, ${client.outputTokens} output; `
      + `${client.cachedTokens} cached)</td><td>${client.averageResponseTime.toFixed(1)} ms</td>`
      + `<td>${client.attemptedTransactions}</td><td>${client.successfulTransactions}</td>`
      + `<td>${escapeHtml(client.agentLabel || 'unknown')}</td></tr>`
    )).join('');
    const decisionRows = aggregate.decisions.map(decision => (
      `<tr><td>${escapeHtml(decision.stationId)}</td><td>${escapeHtml(decision.timestamp)}</td>`
      + `<td>${escapeHtml(decision.tick)}</td><td>${escapeHtml(decision.action)}</td>`
      + `<td class="reason">${escapeHtml(decision.reason)}</td><td>${decision.tokens}</td>`
      + `<td>${Number.isFinite(decision.responseTimeMs)
        ? `${decision.responseTimeMs.toFixed(1)} ms` : '—'}</td>`
      + `<td class="reason">${Number.isFinite(decision.prediction)
        ? `P(accept) ${decision.prediction.toFixed(2)}${decision.beliefs ? '; ' : ''}` : ''}`
      + `${decision.beliefs ? escapeHtml(decision.beliefs) : ''}</td></tr>`
    )).join('');
    const collectiveOutcome = collective.collectiveSuccess === null
      ? 'pending' : (collective.collectiveSuccess ? 'success' : 'failure');

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bazaar agent run ${escapeHtml(report.runId)}</title>
<style>
:root{color-scheme:light;--surface-0:#f5f7fa;--surface-1:#ffffff;--border:#d9e2ec;--grid:#e6e9ee;
--text-primary:#191919;--text-secondary:#5c6670;--heading:#102a43;--table-head:#eaf0f6;--neutral:#c4c9cf;
--series-1:#257de0;--series-2:#f47230;--series-3:#00b894;--series-4:#f2a600;--series-7:#6a4ce2}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--surface-0:#111111;--surface-1:#191919;
--border:#333333;--grid:#2a2a2a;--text-primary:#efefef;--text-secondary:#9c9c9c;--heading:#efefef;
--table-head:#242424;--neutral:#5a5a5a;--series-1:#338ced;--series-2:#e76624;--series-3:#00a888;
--series-4:#d28e05;--series-7:#9887ef}}
body{font:15px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:1200px;padding:0 1rem;color:var(--text-primary);background:var(--surface-0)}
h1,h2,h3{color:var(--heading)} h3{margin:.2rem 0 .4rem;font-size:1rem} h3 small{font-weight:400}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:1rem}
.card,section{background:var(--surface-1);border:1px solid var(--border);border-radius:8px;padding:1rem;margin:1rem 0}
.value{font-size:1.6rem;font-weight:700} .muted,small{color:var(--text-secondary)}
.table-wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;background:var(--surface-1)}
th,td{text-align:left;padding:.65rem;border-bottom:1px solid var(--border);vertical-align:top}
th{background:var(--table-head);white-space:nowrap}td.reason{min-width:280px;overflow-wrap:anywhere}
details{margin-top:.5rem} summary{cursor:pointer;color:var(--text-secondary)}
.chart{width:100%;height:auto;display:block;overflow:visible}
.chart .grid{stroke:var(--grid);stroke-width:1}
.chart .axis{fill:var(--text-secondary);font-size:11px}
.chart .value{fill:var(--text-primary);font-size:11px;font-weight:600}
.chart .line{fill:none;stroke-width:2;stroke-linejoin:round;stroke-linecap:round}
.chart .dot{stroke:var(--surface-1);stroke-width:2}
.chart .marker{fill:var(--text-primary)}
.chart .hit{fill:transparent} .chart .hit:hover{fill:var(--text-primary);fill-opacity:.06}
.chart-title{margin:.4rem 0 0;font-size:.85rem;color:var(--text-secondary)}
.legend{display:flex;flex-wrap:wrap;gap:.4rem 1.2rem;margin:.2rem 0 .8rem;font-size:.85rem}
.legend-item{display:inline-flex;align-items:center;gap:.4rem}
.swatch{width:12px;height:12px;border-radius:3px;display:inline-block}
.stations{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:1rem}
.station{border:1px solid var(--border);border-radius:8px;padding:.75rem}
</style>
</head>
<body>
<h1>Bazaar agent run report</h1>
<p class="muted">Run ${escapeHtml(report.runId)} · Agents ${escapeHtml(aggregate.metrics.agentLabels.join(', ') || 'unknown')} · Updated ${escapeHtml(aggregate.updatedAt)} · Machine-readable metrics in <code>metrics.json</code></p>
<div class="cards">
<div class="card"><small>Total transactions</small><div class="value">${aggregate.totalTransactions}</div></div>
<div class="card"><small>Total advertisements</small><div class="value">${aggregate.totalAdvertisements}</div></div>
<div class="card"><small>Clients reporting</small><div class="value">${aggregate.clients.length}</div></div>
<div class="card"><small>Stations survived</small><div class="value">${collective.stationsSurvived} / ${collective.stations}</div></div>
<div class="card"><small>Offer acceptance rate</small><div class="value">${percent(collective.offerAcceptanceRate)}</div></div>
<div class="card"><small>Collective outcome</small><div class="value">${collectiveOutcome}</div></div>
</div>
<section><h2>Successful trades per tick</h2><p class="muted">Transactions settled at each tick, deduplicated across clients. Hover a column for the trades.</p>
${renderTradesChart(aggregate)}
<details><summary>Table view: activity per tick</summary><p class="muted">Transactions are counted at their settled tick; advertisements use their created tick when supplied, otherwise the first-seen tick. IDs are deduplicated across clients.</p>
<div class="table-wrap"><table><thead><tr><th>Tick</th><th>Advertisements</th><th>Transactions</th></tr></thead><tbody>${tickRows || '<tr><td colspan="3">No activity recorded yet.</td></tr>'}</tbody></table></div></details></section>
<section><h2>Offer outcomes by station</h2><p class="muted">What happened to each offer a station proposed. Acceptance rate is accepted ÷ resolved offers.</p>
${renderOfferOutcomes(aggregate)}</section>
<section><h2>Station state over time</h2><p class="muted">Each station's own snapshot, one point per tick. Every station uses the same scales so the charts compare directly. Hover for values.</p>
${renderStationState(aggregate)}</section>
<section><h2>Comparison metrics</h2><p class="muted">Use these to compare agents across runs. <b>Targeted</b> offers give a resource the recipient advertised seeking; untargeted offers ignore a stated need, and offers to stations with no such advertisement are left out of both; a theory-of-mind agent should target more and be accepted more often. The Brier score (lower is better) appears when the agent reports <code>predicted_acceptance</code> for its offers.</p>
${renderComparisonTable(aggregate)}</section>
<section><h2>Client metrics</h2><div class="table-wrap"><table><thead><tr><th>Client</th><th>Tokens used</th><th>Average response time</th><th>Attempted transactions</th><th>Successful transactions</th><th>Agent</th></tr></thead>
<tbody>${clientRows || '<tr><td colspan="6">No clients recorded yet.</td></tr>'}</tbody></table></div></section>
<section><h2>Client decisions</h2><div class="table-wrap"><table><thead><tr><th>Client</th><th>Time (UTC)</th><th>Tick</th><th>Action</th><th>Decision summary</th><th>Tokens</th><th>Response time</th><th>Prediction and beliefs</th></tr></thead>
<tbody>${decisionRows || '<tr><td colspan="8">No decisions recorded yet.</td></tr>'}</tbody></table></div></section>
</body>
</html>
`;
  }

  function save() {
    fs.mkdirSync(report.clientDirectory, { recursive: true });
    withReportLock(report.runDirectory, () => {
      if (!restored) {
        restoreClientReport();
        restored = true;
      }
      writeAtomically(report.clientFilePath, JSON.stringify(serializeClientReport()));
      const clientReports = fs.readdirSync(report.clientDirectory)
        .filter(file => file.endsWith('.json'))
        .map(file => JSON.parse(fs.readFileSync(path.join(report.clientDirectory, file), 'utf8')));
      const aggregate = aggregateReports(clientReports);
      writeAtomically(report.metricsFilePath, `${JSON.stringify(aggregate.metrics, null, 2)}\n`);
      writeAtomically(report.filePath, renderHtml(aggregate));
    });
  }

  function ensureReport(state) {
    if (!report || report.runId !== String(state.runId)) {
      report = createReport(state);
      restored = false;
      writeConsole(`Agent run report: ${report.filePath}`);
    }
  }

  function recordState(state) {
    const self = state.self;
    const rules = state.rules || {};
    // Keep every scalar rule; rulesVersion names the server's scenario.
    for (const [name, value] of Object.entries(rules)) {
      if (Number.isSafeInteger(value) || (typeof value === 'string' && value)) {
        report.rules[name] = value;
      }
    }
    if (!self || !Number.isSafeInteger(state.tick)) return;
    report.lastTick = state.tick;
    // Keep the newest snapshot for each tick; commands can change state mid-tick.
    report.stateHistory.set(state.tick, {
      tick: state.tick,
      health: self.health,
      failed: Boolean(self.failedOnce) || self.health === 0,
      inventory: bundleOf(self.inventory),
      unmet: bundleOf(self.lastUnmetUpkeep),
      production: bundleOf(self.lastProduction),
    });
    const outcome = nullableValue(state.outcome);
    report.final = {
      tick: state.tick,
      phase: state.phase,
      health: self.health,
      failedOnce: Boolean(self.failedOnce),
      firstFailureTick: nullableValue(self.firstFailureTick),
      shortageTicks: self.shortageTicks,
      fullySuppliedTicks: self.fullySuppliedTicks,
      longestShortageStreak: self.longestShortageStreak,
      inventory: bundleOf(self.inventory),
      importedTotal: bundleOf(self.importedTotal),
      exportedTotal: bundleOf(self.exportedTotal),
      producedTotal: bundleOf(self.producedTotal),
      consumedTotal: bundleOf(self.consumedTotal),
      unmetTotal: bundleOf(self.unmetTotal),
      outcome: outcome && {
        collectiveSuccess: nullableValue(outcome.collectiveSuccess),
        selfFailed: Boolean(outcome.selfFailed),
        aborted: Boolean(outcome.aborted),
      },
    };
  }

  function recordOffers(state) {
    const advertisements = state.advertisements?.items || [];
    for (const offer of state.offers?.items || []) {
      const id = offer.offerId;
      if (id === undefined) continue;
      const known = report.offers.get(String(id));
      const entry = {
        id: String(id),
        proposerId: offer.proposerId,
        recipientId: offer.recipientId,
        give: bundleOf(offer.give),
        receive: bundleOf(offer.receive),
        createdTick: offer.createdTick,
        expiresTick: offer.expiresTick,
        status: OFFER_STATUS[offer.status] || `status ${offer.status}`,
        closedTick: nullableValue(offer.closedTick),
        transactionId: nullableValue(offer.transactionId),
      };
      // Judge targeting against the market the proposer saw when it first appeared.
      if (!known && offer.proposerId === report.stationId) {
        entry.targeted = offerTargeting(offer, advertisements);
      }
      report.offers.set(entry.id, mergeOffer(known, entry));
    }
  }

  return {
    recordSnapshot(state) {
      ensureReport(state);
      recordState(state);
      recordOffers(state);
      for (const advertisement of state.advertisements?.items || []) {
        const id = advertisement.advertisementId;
        if (id === undefined) continue;
        addActivity(report.advertisements, {
          id: String(id),
          stationId: advertisement.stationId,
          tick: Number.isSafeInteger(advertisement.createdTick)
            ? advertisement.createdTick : state.tick,
          exactTick: Number.isSafeInteger(advertisement.createdTick),
        });
      }

      for (const transaction of state.transactions?.items || []) {
        const id = transaction.transactionId;
        if (id === undefined) continue;
        addActivity(report.transactions, {
          id: String(id),
          tick: Number.isSafeInteger(transaction.settledTick)
            ? transaction.settledTick : state.tick,
          exactTick: Number.isSafeInteger(transaction.settledTick),
          offerId: transaction.offerId,
          proposerId: transaction.proposerId,
          recipientId: transaction.recipientId,
          give: bundleOf(transaction.give),
          receive: bundleOf(transaction.receive),
        });
      }
      save();
    },

    /**
     * `prediction` is the agent's own probability (0-1) that its offer will be
     * accepted, and `beliefs` its model of other stations; both are optional
     * and are what a theory-of-mind agent can be scored on.
     */
    recordDecision({ action, reason, usage, responseTimeMs, tick, prediction, beliefs }) {
      if (!report) throw new Error('Cannot record an agent decision before the first state snapshot.');
      const inputTokens = usage?.inputTokens || 0;
      const outputTokens = usage?.outputTokens || 0;
      const cachedTokens = usage?.cachedTokens || 0;
      report.inputTokens += inputTokens;
      report.outputTokens += outputTokens;
      report.cachedTokens += cachedTokens;
      // Entries with no model call, such as a failed station stopping, have no time.
      const timed = Number.isFinite(responseTimeMs);
      if (timed) {
        report.responseTimeTotalMs += responseTimeMs;
        report.responseCount += 1;
      }
      report.decisions.push({
        timestamp: new Date().toISOString(),
        tick: Number.isSafeInteger(tick) ? tick : 'unknown',
        action,
        reason: reason || 'No decision summary was returned.',
        tokens: inputTokens + outputTokens,
        responseTimeMs: timed ? responseTimeMs : null,
        prediction: Number.isFinite(prediction) ? prediction : null,
        beliefs: serializeBeliefs(beliefs),
      });
      save();
    },

    /** The agent's model configuration; saved only when it changes. */
    recordAgentInfo(info) {
      if (!report || !info || typeof info !== 'object') return;
      if (agentConfigKey(info) === agentConfigKey(report.agent)) return;
      report.agent = { ...info };
      save();
    },

    recordAttempt(action, { requestId, prediction } = {}) {
      if (!report) throw new Error('Cannot record a transaction attempt before the first state snapshot.');
      if (action === 'offer' || action === 'accept') report.attemptedTransactions += 1;
      if (requestId) {
        report.commands.set(requestId, {
          requestId,
          action,
          tick: report.lastTick ?? null,
          prediction: Number.isFinite(prediction) ? prediction : null,
          ok: null,
          code: null,
          objectId: null,
        });
      }
      if (requestId || action === 'offer' || action === 'accept') save();
    },

    /** Link a command's result to its attempt: rejection codes and created offer IDs. */
    recordResult(result) {
      if (!report) return;
      const command = report.commands.get(result?.requestId);
      if (!command) return;
      command.ok = Boolean(result.ok);
      command.code = RESULT_CODES[result.code] || (result.code === undefined ? null : `code ${result.code}`);
      const objectId = nullableValue(result.objectId);
      command.objectId = objectId === null ? null : String(objectId);
      save();
    },
  };
}

module.exports = { createAgentRunReportLogger, experimentFromEnv };

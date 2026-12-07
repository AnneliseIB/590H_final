// Per-game metrics and the statistics that compare two conditions. Each game
// is one observation: stations in one game influence each other, so they are
// not independent samples.

const sum = values => values.reduce((total, value) => total + value, 0);
const mean = values => (values.length ? sum(values) / values.length : null);
const finite = values => values.filter(Number.isFinite);
const bundleTotal = bundle => (bundle ? sum(Object.values(bundle).map(Number).filter(Number.isFinite)) : 0);

/**
 * The metrics compared between conditions, in report order. `better` says
 * which direction is an improvement; `group` sorts them in the report.
 */
const METRICS = [
  { key: 'unmetUnits', label: 'Unmet upkeep units (total)', group: 'Outcome', better: 'lower', primary: true },
  { key: 'meanFinalHealth', label: 'Mean final health', group: 'Outcome', better: 'higher' },
  { key: 'meanMinHealth', label: 'Mean lowest health', group: 'Outcome', better: 'higher' },
  { key: 'shortageTicks', label: 'Shortage ticks (total)', group: 'Outcome', better: 'lower' },
  { key: 'stationsSurvived', label: 'Stations survived', group: 'Outcome', better: 'higher' },
  { key: 'trades', label: 'Trades', group: 'Trading', better: 'higher' },
  { key: 'unitsTraded', label: 'Units received in trades', group: 'Trading', better: 'higher' },
  { key: 'offersProposed', label: 'Offers proposed', group: 'Trading', better: null },
  { key: 'offerAcceptanceRate', label: 'Offer acceptance rate', group: 'Trading', better: 'higher' },
  { key: 'targetedShare', label: 'Share of offers targeted', group: 'Trading', better: 'higher' },
  { key: 'targetedAcceptanceRate', label: 'Targeted offer acceptance rate', group: 'Trading', better: 'higher' },
  { key: 'incomingAcceptanceRate', label: 'Incoming offers accepted (rate)', group: 'Trading', better: null },
  { key: 'totalTokens', label: 'Tokens', group: 'Cost', better: 'lower' },
  { key: 'meanResponseSeconds', label: 'Mean response time (s)', group: 'Cost', better: 'lower' },
  { key: 'staleDecisions', label: 'Discarded late decisions', group: 'Cost', better: 'lower' },
  { key: 'blockedDecisions', label: 'Blocked decisions', group: 'Cost', better: 'lower' },
  { key: 'errorDecisions', label: 'Failed model calls', group: 'Cost', better: 'lower' },
];

/** One row of per-game metrics from a run's metrics.json and client reports. */
function gameMetrics(metrics, clientReports = []) {
  const stations = metrics.stations || [];
  const pooled = (field, part) => sum(stations.map(station => station[field]?.[part] || 0));
  const proposedTargeted = pooled('targetedOffers', 'proposed');
  const proposedUntargeted = pooled('untargetedOffers', 'proposed');
  const kinds = kind => sum(stations.map(station => station.decisionsByKind?.[kind] || 0));
  const responses = sum(clientReports.map(report => report.responseCount || 0));
  const predictions = stations.map(station => station.acceptancePredictions).filter(item => item?.count);
  const predictionCount = sum(predictions.map(item => item.count));
  return {
    unmetUnits: sum(stations.map(station => station.unmetUpkeepUnits || 0)),
    meanFinalHealth: mean(finite(stations.map(station => station.finalHealth))),
    meanMinHealth: mean(finite(stations.map(station => station.minHealth))),
    shortageTicks: sum(stations.map(station => station.shortageTicks || 0)),
    stationsSurvived: stations.filter(station => station.survived).length,
    trades: metrics.collective?.totalTransactions ?? null,
    unitsTraded: sum(stations.map(station => bundleTotal(station.unitsReceived))),
    offersProposed: metrics.collective?.offersProposed ?? null,
    offerAcceptanceRate: metrics.collective?.offerAcceptanceRate ?? null,
    targetedShare: proposedTargeted + proposedUntargeted
      ? proposedTargeted / (proposedTargeted + proposedUntargeted) : null,
    targetedAcceptanceRate: pooled('targetedOffers', 'resolved')
      ? pooled('targetedOffers', 'accepted') / pooled('targetedOffers', 'resolved') : null,
    incomingAcceptanceRate: sum(stations.map(station => station.incomingOffers || 0))
      ? sum(stations.map(station => station.incomingAccepted || 0))
        / sum(stations.map(station => station.incomingOffers || 0)) : null,
    totalTokens: metrics.collective?.totalTokens ?? null,
    meanResponseSeconds: responses
      ? sum(clientReports.map(report => report.responseTimeTotalMs || 0)) / responses / 1000 : null,
    staleDecisions: kinds('stale'),
    blockedDecisions: kinds('blocked'),
    errorDecisions: kinds('error'),
    // Theory-of-mind only: pooled squared error of predicted_acceptance.
    predictionCount,
    brierScore: predictionCount
      ? sum(predictions.map(item => item.brierScore * item.count)) / predictionCount : null,
    meanPredictedAcceptance: predictionCount
      ? sum(predictions.map(item => item.meanPrediction * item.count)) / predictionCount : null,
    actualAcceptance: predictionCount
      ? sum(predictions.map(item => item.actualRate * item.count)) / predictionCount : null,
  };
}

function standardDeviation(values) {
  if (values.length < 2) return null;
  const average = mean(values);
  return Math.sqrt(sum(values.map(value => (value - average) ** 2)) / (values.length - 1));
}

/** A small seeded generator, so bootstrap intervals are reproducible. */
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function combinations(count, size) {
  const result = [];
  const pick = (start, chosen) => {
    if (chosen.length === size) {
      result.push([...chosen]);
      return;
    }
    for (let index = start; index < count; index += 1) pick(index + 1, [...chosen, index]);
  };
  pick(0, []);
  return result;
}

/**
 * Two-sided permutation test of the difference in means (b - a): exact when
 * the number of splits is small, otherwise from `samples` random splits.
 */
function permutationTest(a, b, { samples = 20000, random = seededRandom(1) } = {}) {
  const pooledValues = [...a, ...b];
  const observed = Math.abs(mean(b) - mean(a));
  const total = sum(pooledValues);
  const differenceFor = indices => {
    const groupB = sum(indices.map(index => pooledValues[index]));
    return Math.abs(groupB / b.length - (total - groupB) / a.length);
  };
  const tolerance = 1e-9 * Math.max(1, observed);
  let splits = 0;
  let extreme = 0;
  let exact = true;
  const binomial = combinationsCount(pooledValues.length, b.length);
  if (binomial <= 100000) {
    for (const indices of combinations(pooledValues.length, b.length)) {
      splits += 1;
      if (differenceFor(indices) >= observed - tolerance) extreme += 1;
    }
  } else {
    exact = false;
    const indices = pooledValues.map((_, index) => index);
    for (; splits < samples; splits += 1) {
      for (let index = indices.length - 1; index > 0; index -= 1) {
        const other = Math.floor(random() * (index + 1));
        [indices[index], indices[other]] = [indices[other], indices[index]];
      }
      if (differenceFor(indices.slice(0, b.length)) >= observed - tolerance) extreme += 1;
    }
  }
  return { p: extreme / splits, splits, exact, smallestPossibleP: exact ? 2 / splits : null };
}

function combinationsCount(count, size) {
  let result = 1;
  for (let index = 1; index <= size; index += 1) result = (result * (count - size + index)) / index;
  return Math.round(result);
}

/** Percentile bootstrap interval for the difference in means (b - a). */
function bootstrapInterval(a, b, { samples = 10000, random = seededRandom(2), level = 0.95 } = {}) {
  const resample = values => values.map(() => values[Math.floor(random() * values.length)]);
  const differences = [];
  for (let index = 0; index < samples; index += 1) differences.push(mean(resample(b)) - mean(resample(a)));
  differences.sort((left, right) => left - right);
  const tail = (1 - level) / 2;
  return [differences[Math.floor(tail * samples)], differences[Math.ceil((1 - tail) * samples) - 1]];
}

/** Compare one metric between conditions a and b; null when either has no values. */
function compareMetric(aValues, bValues) {
  const a = finite(aValues);
  const b = finite(bValues);
  if (!a.length || !b.length) return null;
  const pooledSd = Math.sqrt((((a.length - 1) * (standardDeviation(a) ?? 0) ** 2)
    + ((b.length - 1) * (standardDeviation(b) ?? 0) ** 2)) / Math.max(a.length + b.length - 2, 1));
  return {
    a: { n: a.length, mean: mean(a), sd: standardDeviation(a) },
    b: { n: b.length, mean: mean(b), sd: standardDeviation(b) },
    difference: mean(b) - mean(a),
    interval: bootstrapInterval(a, b),
    // Cohen's d: the difference in pooled standard deviations.
    effectSize: pooledSd > 0 ? (mean(b) - mean(a)) / pooledSd : null,
    test: permutationTest(a, b),
  };
}

module.exports = {
  METRICS,
  compareMetric,
  gameMetrics,
  permutationTest
};

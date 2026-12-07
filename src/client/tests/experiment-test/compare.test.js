const { test } = require('node:test');
const assert = require('node:assert/strict');
const { compareMetric, gameMetrics, permutationTest } = require('../../experiment/compare');

test('the exact permutation test reaches its smallest p only with complete separation', () => {
  const separated = permutationTest([21, 29, 32, 44], [2, 4, 4, 8]);
  assert.equal(separated.exact, true);
  assert.equal(separated.splits, 70);
  assert.equal(separated.p, 2 / 70);
  assert.equal(permutationTest([1, 2, 3, 4], [1, 2, 3, 4]).p, 1);
});

test('compares means with a bootstrap interval and an effect size', () => {
  const result = compareMetric([10, 12, 14], [20, 22, 24, null]);
  assert.equal(result.b.n, 3);
  assert.equal(result.difference, 10);
  assert.ok(result.interval[0] > 0 && result.interval[1] <= 14);
  assert.equal(result.effectSize, 5);
  assert.equal(compareMetric([], [1]), null);
});

test('pools per-game metrics over stations', () => {
  const station = (unmet, finalHealth, predictions) => ({
    unmetUpkeepUnits: unmet, finalHealth, minHealth: finalHealth, shortageTicks: 1, survived: true,
    unitsReceived: { water: 2, food: 1, components: 0 },
    targetedOffers: { proposed: 3, resolved: 2, accepted: 1 },
    untargetedOffers: { proposed: 1, resolved: 1, accepted: 0 },
    incomingOffers: 2, incomingAccepted: 1,
    decisionsByKind: { stale: 2, blocked: 1 },
    acceptancePredictions: predictions,
  });
  const metrics = gameMetrics({
    collective: { totalTransactions: 5, offersProposed: 8, offerAcceptanceRate: 0.5, totalTokens: 100 },
    stations: [
      station(4, 90, { count: 1, brierScore: 0.1, meanPrediction: 0.8, actualRate: 1 }),
      station(6, 70, { count: 3, brierScore: 0.3, meanPrediction: 0.6, actualRate: 0 }),
    ],
  }, [{ responseTimeTotalMs: 3000, responseCount: 2 }, { responseTimeTotalMs: 1000, responseCount: 2 }]);
  assert.equal(metrics.unmetUnits, 10);
  assert.equal(metrics.meanFinalHealth, 80);
  assert.equal(metrics.unitsTraded, 6);
  assert.equal(metrics.targetedShare, 0.75);
  assert.equal(metrics.targetedAcceptanceRate, 0.5);
  assert.equal(metrics.meanResponseSeconds, 1);
  assert.equal(metrics.staleDecisions, 4);
  assert.equal(metrics.predictionCount, 4);
  assert.ok(Math.abs(metrics.brierScore - 0.25) < 1e-12);
});

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { readManifest } = require('./experiment/plan');
const { METRICS, compareMetric, gameMetrics } = require('./experiment/compare');

const USAGE = `Usage: npm run compare -- --experiment-id <id> [--baseline <condition>] [--treatment <condition>]

Reads logs/experiments/<id>/manifest.jsonl (under BAZAAR_AGENT_REPORT_DIR if set),
keeps the games that ended 'ok' on the experiment's one scenario, and compares
the conditions with each game as one observation. Writes games.csv and
summary.md next to the manifest and prints the summary.`;

const REPORT_DIRECTORY = path.resolve(process.env.BAZAAR_AGENT_REPORT_DIR || path.join(__dirname, 'logs'));

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function format(value, digits = 2) {
  if (value === null || value === undefined) return '—';
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(digits);
}

function loadGames(experimentDirectory, manifest) {
  const scenarios = new Set(manifest.filter(entry => entry.status === 'ok').map(entry => entry.rules_version));
  if (scenarios.size > 1) {
    fail(`The experiment's ok games ran on ${scenarios.size} scenarios (${[...scenarios].join(', ')}); `
      + 'compare one scenario at a time.');
  }
  const excluded = manifest.filter(entry => entry.status !== 'ok');
  const games = manifest.filter(entry => entry.status === 'ok').map(entry => {
    const metricsPath = path.resolve(experimentDirectory, entry.metrics_path);
    const clientsDirectory = path.join(path.dirname(metricsPath), '.clients');
    const clients = fs.existsSync(clientsDirectory)
      ? fs.readdirSync(clientsDirectory).filter(file => file.endsWith('.json'))
        .map(file => readJson(path.join(clientsDirectory, file)))
      : [];
    return { ...entry, metrics: gameMetrics(readJson(metricsPath), clients) };
  });
  return { games, excluded, scenario: [...scenarios][0] ?? null };
}

function writeCsv(file, games) {
  const keys = [...METRICS.map(metric => metric.key), 'predictionCount', 'brierScore',
    'meanPredictedAcceptance', 'actualAcceptance'];
  const lines = [['condition', 'repeat', 'run_id', ...keys].join(',')];
  for (const game of games) {
    lines.push([game.condition, game.repeat, game.run_id,
      ...keys.map(key => game.metrics[key] ?? '')].join(','));
  }
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
}

function summarize({ experimentId, scenario, games, excluded, baseline, treatment }) {
  const valuesFor = (condition, key) => games.filter(game => game.condition === condition)
    .map(game => game.metrics[key]);
  const count = condition => games.filter(game => game.condition === condition).length;
  const lines = [
    `# ${experimentId}: ${treatment} vs ${baseline}`,
    '',
    `Scenario \`${scenario}\`. Games: ${count(baseline)} ${baseline}, ${count(treatment)} ${treatment}`
      + (excluded.length ? `; ${excluded.length} excluded (${excluded.map(entry => `${entry.condition} r${entry.repeat}: ${entry.status}`).join(', ')}).` : '.'),
    '',
    'Each game is one observation. Difference = treatment − baseline, with a 95% bootstrap '
      + 'interval; p is a two-sided permutation test (exact when all splits can be listed). '
      + 'd is Cohen\'s d.',
    '',
    `| Group | Metric | ${baseline} | ${treatment} | Difference [95% CI] | d | p | Favours |`,
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  let smallestP;
  for (const metric of METRICS) {
    const result = compareMetric(valuesFor(baseline, metric.key), valuesFor(treatment, metric.key));
    if (!result) continue;
    smallestP ??= result.test.smallestPossibleP;
    const favours = !metric.better || result.difference === 0 ? '—'
      : (result.difference < 0) === (metric.better === 'lower') ? treatment : baseline;
    const meanSd = side => `${format(side.mean)} ± ${format(side.sd)}`;
    lines.push(`| ${metric.group} | ${metric.primary ? `**${metric.label}** (primary)` : metric.label} `
      + `| ${meanSd(result.a)} | ${meanSd(result.b)} `
      + `| ${format(result.difference)} [${format(result.interval[0])}, ${format(result.interval[1])}] `
      + `| ${format(result.effectSize)} | ${format(result.test.p, 3)} | ${favours} |`);
  }
  if (smallestP) {
    lines.push('', `With these group sizes the smallest possible two-sided p is ${format(smallestP, 3)}.`);
  }

  const tomGames = games.filter(game => game.condition === treatment && game.metrics.predictionCount);
  if (tomGames.length) {
    const predictions = tomGames.reduce((total, game) => total + game.metrics.predictionCount, 0);
    const weighted = key => tomGames.reduce((total, game) =>
      total + game.metrics[key] * game.metrics.predictionCount, 0) / predictions;
    lines.push('', `## ${treatment} acceptance predictions`, '',
      `${predictions} resolved offers with a prediction: mean predicted acceptance `
      + `${format(weighted('meanPredictedAcceptance'))}, actual ${format(weighted('actualAcceptance'))}, `
      + `Brier score ${format(weighted('brierScore'), 3)} (0.25 matches always predicting 50%).`);
  }

  lines.push('', '## Games', '', '| Condition | Repeat | Run | Unmet units | Mean final health | Trades |',
    '| --- | --- | --- | --- | --- | --- |');
  for (const game of [...games].sort((left, right) => left.repeat - right.repeat)) {
    lines.push(`| ${game.condition} | ${game.repeat} | ${game.run_id} | ${format(game.metrics.unmetUnits)} `
      + `| ${format(game.metrics.meanFinalHealth)} | ${format(game.metrics.trades)} |`);
  }
  return `${lines.join('\n')}\n`;
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        'experiment-id': { type: 'string' },
        baseline: { type: 'string', default: 'aibowers-agent' },
        treatment: { type: 'string', default: 'tom-agent' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
    }));
  } catch (error) {
    fail(error.message);
  }
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (!values['experiment-id']) fail(`--experiment-id is required.\n\n${USAGE}`);
  const experimentDirectory = path.join(REPORT_DIRECTORY, 'experiments', values['experiment-id']);
  const manifest = readManifest(path.join(experimentDirectory, 'manifest.jsonl'));
  if (!manifest.length) fail(`No manifest in ${experimentDirectory}.`);

  const { games, excluded, scenario } = loadGames(experimentDirectory, manifest);
  writeCsv(path.join(experimentDirectory, 'games.csv'), games);
  const summary = summarize({
    experimentId: values['experiment-id'], scenario, games, excluded,
    baseline: values.baseline, treatment: values.treatment,
  });
  fs.writeFileSync(path.join(experimentDirectory, 'summary.md'), summary);
  console.log(summary);
  console.log(`Wrote ${path.join(experimentDirectory, 'games.csv')} and summary.md.`);
}

main();

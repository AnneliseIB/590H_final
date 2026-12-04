const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  appendManifest, buildSchedule, isFreshWorld, judgeGame, readManifest, remainingSlots,
} = require('../../experiment/plan');

test('rotates the condition order each repeat', () => {
  assert.deepEqual(buildSchedule(['base', 'tom'], 3).map(slot => `${slot.repeat}${slot.condition}`),
    ['1base', '1tom', '2tom', '2base', '3base', '3tom']);
  assert.deepEqual(buildSchedule(['a', 'b', 'c'], 2).map(slot => slot.condition),
    ['a', 'b', 'c', 'b', 'c', 'a']);
});

test('resumes by replaying only games that did not end ok', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bazaar-experiment-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const manifestPath = path.join(directory, 'nested', 'manifest.jsonl');
  assert.deepEqual(readManifest(manifestPath), []);
  appendManifest(manifestPath, { condition: 'base', repeat: 1, status: 'ok' });
  appendManifest(manifestPath, { condition: 'tom', repeat: 1, status: 'timeout' });

  const remaining = remainingSlots(buildSchedule(['base', 'tom'], 2), readManifest(manifestPath));
  assert.deepEqual(remaining, [
    { condition: 'tom', repeat: 1 }, { condition: 'tom', repeat: 2 }, { condition: 'base', repeat: 2 },
  ]);
});

test('accepts only a world no game has used and that has not started', () => {
  const used = new Set(['demo-old']);
  assert.equal(isFreshWorld({ run_id: 'demo-new', phase: 'READY' }, used), true);
  assert.equal(isFreshWorld({ run_id: 'demo-old', phase: 'READY' }, used), false);
  assert.equal(isFreshWorld({ run_id: 'demo-new', phase: 'FINISHED' }, used), false);
  assert.throws(() => isFreshWorld({ players: [] }, used), /--repeat-runs/);
});

test('judges a game ok only when every check passes for the expected condition', () => {
  const metrics = {
    agentLabels: ['tom-agent'],
    experiment: { id: 'exp', repeat: 1 },
    validity: { finished: true, sameAgentLabel: true, sameAgentConfig: true, sameExperiment: true },
  };
  const game = { exitCode: 0, timedOut: false, metrics, condition: 'tom-agent', experimentId: 'exp' };
  assert.deepEqual(judgeGame(game), { status: 'ok', problems: [] });

  assert.equal(judgeGame({ ...game, timedOut: true }).status, 'timeout');
  assert.equal(judgeGame({ ...game, metrics: undefined }).status, 'failed');
  assert.equal(judgeGame({ ...game, exitCode: 1 }).status, 'failed');
  const unfinished = judgeGame({ ...game, metrics: { ...metrics, validity: { ...metrics.validity, finished: false } } });
  assert.deepEqual(unfinished, { status: 'invalid', problems: ['Validity check finished failed.'] });
  assert.equal(judgeGame({ ...game, condition: 'aibowers-agent' }).status, 'invalid');
  assert.equal(judgeGame({ ...game, experimentId: 'other' }).status, 'invalid');
});

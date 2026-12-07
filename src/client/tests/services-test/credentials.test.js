const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadStationToken } = require('../../services/credentials');

test('selects only the requested station and requires exactly one entry', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bazaar-credentials-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const credentials = path.join(directory, 'credentials.json');
  fs.writeFileSync(credentials, JSON.stringify({
    run_id: 'demo-1',
    players: [
      { station_id: 'P01', token: 'temporary-token-1' },
      { station_id: 'P02', token: 'temporary-token-2' },
      { station_id: 'P04', token: 'temporary-token-4a' },
      { station_id: 'P04', token: 'temporary-token-4b' },
    ],
  }));

  assert.equal(loadStationToken(credentials, 'P02'), 'temporary-token-2');
  assert.throws(() => loadStationToken(credentials, 'P03'), /exactly one entry/);
  assert.throws(() => loadStationToken(credentials, 'P04'), /exactly one entry/);
});

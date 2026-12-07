const fs = require('node:fs');

/**
 * The token for one station from a credentials file shaped like
 * { players: [{ station_id, token }] }. The station must appear exactly once,
 * so a duplicated or missing entry is an error rather than a silent guess.
 */
function loadStationToken(credentialsPath, stationId) {
  const credentials = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
  const matches = (credentials.players || []).filter(player => player?.station_id === stationId);
  if (matches.length !== 1 || typeof matches[0].token !== 'string' || !matches[0].token) {
    throw new Error(`${credentialsPath} must contain exactly one entry with a token for station ${stationId}.`);
  }
  return matches[0].token;
}

module.exports = { loadStationToken };

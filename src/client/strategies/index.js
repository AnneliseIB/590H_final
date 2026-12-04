
const { AGENT_CONDITIONS } = require('./agent-based/conditions');
const { createGenerous2Strategy } = require('./rule-based/generous-2');

const strategies = new Map([
  ...AGENT_CONDITIONS,
  ['generous-2', createGenerous2Strategy],
]);

function getStrategyNames() {
  return [...strategies.keys()];
}

function getStrategyFactory(name) {
  const factory = strategies.get(name);
  if (!factory) {
    throw new Error(
      `${name ? `Unknown strategy: ${name}.` : 'Missing --strategy.'} Available strategies: ${getStrategyNames().join(', ')}`,
    );
  }
  return factory;
}

module.exports = { getStrategyFactory, getStrategyNames };

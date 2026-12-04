
const { createGenerousStrategy } = require('./generous');
const { createGenerous2Strategy } = require('./generous-2');
const { createAibowersAgentStrategy } = require('./agent-strategy');

const strategies = new Map([
  ['aibowers-agent', createAibowersAgentStrategy],
  ['generous', createGenerousStrategy],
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

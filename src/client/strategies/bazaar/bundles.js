const { RESOURCE_ID, RESOURCE_NAMES } = require('./constants');

/** A bundle with no units of any resource. */
function zeroBundle() {
  return Object.fromEntries(RESOURCE_NAMES.map(name => [name, 0]));
}

function total(bundle) {
  return RESOURCE_NAMES.reduce((sum, name) => sum + bundle[name], 0);
}

function sameBundle(left, right) {
  return RESOURCE_NAMES.every(name => left?.[name] === right?.[name]);
}

/** Exactly the three resources, each a safe non-negative integer. */
function isValidBundle(bundle) {
  return Boolean(bundle && typeof bundle === 'object' && !Array.isArray(bundle)
    && Object.keys(bundle).length === RESOURCE_NAMES.length
    && RESOURCE_NAMES.every(name => Number.isSafeInteger(bundle[name]) && bundle[name] >= 0));
}

function hasSafeInventory(inventory) {
  return Boolean(inventory && RESOURCE_NAMES.every(name =>
    Number.isSafeInteger(inventory[name]) && inventory[name] >= 0));
}

/** The name of a numeric resource ID, or undefined if it is not one. */
function resourceName(id) {
  return RESOURCE_NAMES.find(name => RESOURCE_ID[name] === id);
}

module.exports = {
  hasSafeInventory,
  isValidBundle,
  resourceName,
  sameBundle,
  total,
  zeroBundle,
};

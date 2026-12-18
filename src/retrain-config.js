'use strict';
// Feature and model settings shared by the training code (same values as the original retrain.py).

// Stock codes that are fees, postage, adjustments and samples, not products
const NON_PRODUCT_CODES = new Set([
  'AMAZONFEE', 'B', 'BANK CHARGES', 'C2', 'CRUK', 'D', 'DOT', 'M', 'm', 'PADS', 'POST', 'S',
]);

// The 10 input features, in the order the model expects
const FEATURES = [
  'lag_1', 'lag_2', 'lag_3', 'lag_4',
  'rolling_mean_4', 'rolling_std_4', 'rolling_mean_8',
  'month', 'week_of_year', 'UnitPrice',
];
const MIN_HISTORY_WEEKS = 8; // the same rule the server uses
const WINDOW_WEEKS = 5 * 52; // five 52-week years

function isProduct(code) {
  return !NON_PRODUCT_CODES.has(code) && !code.toLowerCase().startsWith('gift_');
}

module.exports = { NON_PRODUCT_CODES, FEATURES, MIN_HISTORY_WEEKS, WINDOW_WEEKS, isProduct };

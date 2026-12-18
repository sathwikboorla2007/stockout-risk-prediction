'use strict';
// Flag exceptionally thin weeks across the catalogue, never individual slow sellers.
function sparseWeeks(counts) {
  const recent = [];
  const sparse = new Set();
  for (const [week, count] of [...counts].sort(([a], [b]) => a - b)) {
    const typical = [...recent].sort((a,b) => a-b)[1];
    if (recent.length === 4 && count < typical / 10) sparse.add(week);
    else {
      recent.push(count);
      if (recent.length > 4) recent.shift();
    }
  }
  return sparse;
}
module.exports = { sparseWeeks };

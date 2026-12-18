'use strict';
// Product name and code search. Pure JavaScript.
const WORD_SPLIT = /[^a-z0-9]+/;

// products: [{code, name}] -> search index with lowercase text and word lists
function buildIndex(products) {
  return products.map((p) => {
    const lowerName = (p.name || '').toLowerCase();
    return {
      code: p.code,
      name: p.name || '',
      lower_code: p.code.toLowerCase(),
      lower_name: lowerName,
      words: lowerName.split(WORD_SPLIT).filter(Boolean),
    };
  });
}

// Names or codes that START with the text, or where every typed word starts a word in the name.
// Names that start with the text are listed first.
function searchProducts(index, text, limit = 10) {
  const query = text.trim().toLowerCase();
  if (!query) return [];
  const tokens = query.split(WORD_SPLIT).filter(Boolean);
  const startMatches = [];
  const wordMatches = [];
  for (const p of index) {
    if (p.lower_name.startsWith(query) || p.lower_code.startsWith(query)) {
      startMatches.push(p);
    } else if (tokens.length && tokens.every((t) => p.words.some((w) => w.startsWith(t)))) {
      wordMatches.push(p);
    }
  }
  return [...startMatches, ...wordMatches].slice(0, limit).map((p) => ({ code: p.code, name: p.name }));
}

module.exports = { buildIndex, searchProducts, WORD_SPLIT };

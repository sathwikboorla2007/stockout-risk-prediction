'use strict';
// Gradient-boosted regression trees with absolute-error loss, written in plain JavaScript.
// It follows scikit-learn's HistGradientBoostingRegressor (the model the original project used):
//   - features are binned into up to 255 histogram bins,
//   - trees grow leaf-wise (best split first) up to max_leaf_nodes and max_depth,
//   - each leaf value is the median residual times the learning rate,
//   - the starting prediction is the median of the target.
// The trees are returned in the same JSON layout the forecast code reads (see src/forecast.js).
// Early stopping is not used, so a retrained model can differ slightly from the scikit-learn one.

const MAX_BINS = 255;
const HIST = MAX_BINS + 1;

function median(values) {
  const n = values.length;
  if (n === 0) return 0;
  const sorted = Float64Array.from(values).sort();
  const mid = n >> 1;
  return n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Cut points between histogram bins for one feature column.
function binThresholds(column) {
  const sorted = Float64Array.from(column).sort();
  const distinct = [];
  for (const v of sorted) {
    if (distinct.length === 0 || v !== distinct[distinct.length - 1]) distinct.push(v);
  }
  if (distinct.length <= 1) return [];
  if (distinct.length <= MAX_BINS) {
    const cuts = [];
    for (let i = 0; i + 1 < distinct.length; i++) cuts.push((distinct[i] + distinct[i + 1]) / 2);
    return cuts;
  }
  // Too many distinct values: use evenly spaced percentiles (linear interpolation, like numpy).
  const n = sorted.length;
  const cuts = [];
  for (let i = 1; i < MAX_BINS; i++) {
    const pos = (i / MAX_BINS) * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    const value = sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
    if (cuts.length === 0 || value > cuts[cuts.length - 1]) cuts.push(value);
  }
  return cuts;
}

// Number of cut points below x: x <= cuts[j] exactly when bin(x) <= j.
function binOf(x, cuts) {
  let lo = 0;
  let hi = cuts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cuts[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function fitAbsoluteErrorGBDT(X, y, nFeatures, options = {}) {
  const learningRate = options.learningRate ?? 0.05;
  const maxIter = options.maxIter ?? 150;
  const maxDepth = options.maxDepth ?? 5;
  const maxLeafNodes = options.maxLeafNodes ?? 31;
  const minSamplesLeaf = options.minSamplesLeaf ?? 20;
  const n = y.length;
  const F = nFeatures;

  // 1. Bin every feature once.
  const cuts = [];
  const binned = new Uint8Array(n * F);
  for (let f = 0; f < F; f++) {
    const column = new Float64Array(n);
    for (let i = 0; i < n; i++) column[i] = X[i * F + f];
    const c = binThresholds(column);
    cuts.push(c);
    for (let i = 0; i < n; i++) binned[i * F + f] = binOf(column[i], c);
  }
  const binsPerFeature = cuts.map((c) => c.length + 1);

  // Best split of the samples in idx: largest drop in summed absolute error.
  function bestSplit(idx, grad) {
    const count = new Float64Array(F * HIST);
    const sum = new Float64Array(F * HIST);
    let G = 0;
    for (let k = 0; k < idx.length; k++) {
      const i = idx[k];
      const g = grad[i];
      G += g;
      const base = i * F;
      for (let f = 0; f < F; f++) {
        const slot = f * HIST + binned[base + f];
        count[slot] += 1;
        sum[slot] += g;
      }
    }
    const N = idx.length;
    const parentScore = (G * G) / N;
    let best = null;
    for (let f = 0; f < F; f++) {
      let GL = 0;
      let NL = 0;
      for (let b = 0; b < binsPerFeature[f] - 1; b++) {
        GL += sum[f * HIST + b];
        NL += count[f * HIST + b];
        const NR = N - NL;
        if (NL < minSamplesLeaf || NR < minSamplesLeaf) continue;
        const GR = G - GL;
        const gain = (GL * GL) / NL + (GR * GR) / NR - parentScore;
        if (gain > 1e-12 && (!best || gain > best.gain)) best = { gain, f, bin: b, threshold: cuts[f][b] };
      }
    }
    return best;
  }

  // Leaf-wise tree growth. Returns the node list (root first) and the samples in each leaf.
  function buildTree(grad) {
    const nodes = [{ leaf: true }];
    const leafSamples = new Map();
    const rootIdx = new Int32Array(n);
    for (let i = 0; i < n; i++) rootIdx[i] = i;
    leafSamples.set(0, rootIdx);
    let leaves = 1;
    const candidates = [];
    const consider = (nodeIndex, idx, depth) => {
      if (depth >= maxDepth || idx.length < 2 * minSamplesLeaf) return;
      const split = bestSplit(idx, grad);
      if (split) candidates.push({ nodeIndex, idx, depth, split });
    };
    consider(0, rootIdx, 0);

    while (leaves < maxLeafNodes && candidates.length > 0) {
      let pick = 0;
      for (let c = 1; c < candidates.length; c++) {
        if (candidates[c].split.gain > candidates[pick].split.gain) pick = c;
      }
      const { nodeIndex, idx, depth, split } = candidates.splice(pick, 1)[0];
      const left = [];
      const right = [];
      for (let k = 0; k < idx.length; k++) {
        const i = idx[k];
        if (binned[i * F + split.f] <= split.bin) left.push(i);
        else right.push(i);
      }
      const leftIdx = Int32Array.from(left);
      const rightIdx = Int32Array.from(right);
      const leftNode = nodes.length;
      nodes.push({ leaf: true });
      const rightNode = nodes.length;
      nodes.push({ leaf: true });
      nodes[nodeIndex] = {
        leaf: false, v: 0, f: split.f, t: split.threshold, miss_left: true, l: leftNode, r: rightNode,
      };
      leafSamples.delete(nodeIndex);
      leafSamples.set(leftNode, leftIdx);
      leafSamples.set(rightNode, rightIdx);
      leaves += 1;
      consider(leftNode, leftIdx, depth + 1);
      consider(rightNode, rightIdx, depth + 1);
    }
    return { nodes, leafSamples };
  }

  const baseline = median(y);
  const raw = new Float64Array(n).fill(baseline);
  const grad = new Float64Array(n);
  const trees = [];

  for (let iter = 0; iter < maxIter; iter++) {
    // Gradient of the absolute error: the sign of (prediction - target).
    for (let i = 0; i < n; i++) grad[i] = raw[i] > y[i] ? 1 : raw[i] < y[i] ? -1 : 0;

    const { nodes, leafSamples } = buildTree(grad);
    for (const [nodeIndex, idx] of leafSamples) {
      const residuals = new Float64Array(idx.length);
      for (let k = 0; k < idx.length; k++) residuals[k] = y[idx[k]] - raw[idx[k]];
      const value = learningRate * median(residuals);
      nodes[nodeIndex] = { leaf: true, v: value, f: 0, t: 0, miss_left: true, l: -1, r: -1 };
      for (let k = 0; k < idx.length; k++) raw[idx[k]] += value;
    }
    trees.push(nodes);
    if (options.onIteration) options.onIteration(iter + 1);
  }
  return { baseline, trees };
}

// Prediction for one row, using the same layout as the saved model.
function predictRow(baseline, trees, x) {
  let total = baseline;
  for (const nodes of trees) {
    let node = nodes[0];
    while (!node.leaf) {
      const value = x[node.f];
      const goLeft = Number.isNaN(value) ? node.miss_left : value <= node.t;
      node = nodes[goLeft ? node.l : node.r];
    }
    total += node.v;
  }
  return total;
}

module.exports = { fitAbsoluteErrorGBDT, predictRow, median, binThresholds, binOf };

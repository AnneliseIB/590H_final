// Dependency-free SVG charts for the self-contained agent run report. Colors are
// CSS custom properties defined by the report page, so light and dark modes swap
// in one place. Every chart has a <title> tooltip per hover target and the
// report pairs each chart with a table view.

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

/**
 * The smallest clean step (1, 2 or 5 times a power of ten, never below 1 since
 * every plotted quantity is a whole count) that spans `max` in at most
 * `maxIntervals` gridline intervals.
 */
function niceStep(max, maxIntervals = 5) {
  const target = Math.max(max, 1);
  for (let power = 1; ; power *= 10) {
    const step = [1, 2, 5].map(multiple => multiple * power)
      .find(candidate => Math.ceil(target / candidate) <= maxIntervals);
    if (step) return step;
  }
}

/** Round up to a multiple of the clean tick step so the top gridline is labeled. */
function niceMax(value) {
  if (!(value > 0)) return 1;
  const step = niceStep(value);
  return Math.ceil(value / step) * step;
}

function axisTicks(max) {
  const step = niceStep(max);
  const ticks = [];
  for (let tick = 0; tick <= max + step / 1000; tick += step) ticks.push(tick);
  return ticks;
}

function formatTick(value) {
  return Number.isInteger(value) ? value.toLocaleString('en-US') : value.toFixed(1);
}

function xTicks(xMax, count = 6) {
  if (xMax <= 0) return [0];
  const step = Math.max(1, Math.ceil(xMax / count));
  const ticks = [];
  for (let tick = 0; tick <= xMax; tick += step) ticks.push(tick);
  return ticks;
}

/** A bar with a 4px rounded data end and a square end at the baseline. */
function roundedBarPath(x, y, width, height, radius, orientation) {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  if (orientation === 'up') {
    return `M${x},${y + height}V${y + r}Q${x},${y} ${x + r},${y}`
      + `H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${y + height}Z`;
  }
  // Rightward: square on the left, rounded on the right.
  return `M${x},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}`
    + `V${y + height - r}Q${x + width},${y + height} ${x + width - r},${y + height}H${x}Z`;
}

function frame({ width, height, label, body }) {
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" `
    + `aria-label="${escapeXml(label)}" preserveAspectRatio="xMidYMid meet">${body}</svg>`;
}

function legend(series) {
  return `<div class="legend">${series.map(({ name, color }) => (
    `<span class="legend-item"><span class="swatch" style="background:${color}"></span>`
    + `${escapeXml(name)}</span>`
  )).join('')}</div>`;
}

/**
 * Line chart over ticks. Each series is { name, color, points: [{ x, y }] }.
 * `markers` are x positions drawn as dots on the baseline (for example trades).
 * `describe(x)` returns the tooltip text for one tick's hover band.
 */
function lineChart({
  series, xMax, yMax, label, describe, markers = [], width = 520, height,
}) {
  // Markers get their own strip under the baseline so they never sit on a line.
  const margin = { left: 40, right: 14, top: 10, bottom: markers.length ? 40 : 26 };
  height ??= (markers.length ? 204 : 190);
  const plotWidth = width - margin.left - margin.right;
  const plotHeight = height - margin.top - margin.bottom;
  const top = niceMax(yMax);
  const xSpan = Math.max(xMax, 1);
  const sx = x => margin.left + (x / xSpan) * plotWidth;
  const sy = y => margin.top + plotHeight - (y / top) * plotHeight;
  const parts = [];

  for (const tick of axisTicks(top)) {
    const y = sy(tick);
    parts.push(`<line class="grid" x1="${margin.left}" x2="${width - margin.right}" y1="${y}" y2="${y}"/>`);
    parts.push(`<text class="axis" x="${margin.left - 6}" y="${y + 4}" text-anchor="end">${formatTick(tick)}</text>`);
  }
  for (const tick of xTicks(xMax)) {
    parts.push(`<text class="axis" x="${sx(tick)}" y="${height - 6}" text-anchor="middle">${tick}</text>`);
  }

  for (const { color, points } of series) {
    if (!points.length) continue;
    const d = points.map(({ x, y }, index) => `${index ? 'L' : 'M'}${sx(x).toFixed(1)},${sy(y).toFixed(1)}`).join('');
    parts.push(`<path class="line" d="${d}" stroke="${color}"/>`);
    const last = points[points.length - 1];
    parts.push(`<circle class="dot" cx="${sx(last.x)}" cy="${sy(last.y)}" r="4" fill="${color}"/>`);
  }

  const markerY = sy(0) + 12;
  for (const marker of markers) {
    parts.push(`<circle class="dot marker" cx="${sx(marker.x)}" cy="${markerY}" r="4">`
      + `<title>${escapeXml(marker.label)}</title></circle>`);
  }

  // One hover band per tick that has data, wider than the marks it describes.
  const xs = [...new Set(series.flatMap(({ points }) => points.map(point => point.x)))]
    .sort((left, right) => left - right);
  const band = plotWidth / (xSpan + 1);
  for (const x of xs) {
    parts.push(`<rect class="hit" x="${(sx(x) - band / 2).toFixed(1)}" y="${margin.top}" `
      + `width="${band.toFixed(1)}" height="${plotHeight}"><title>${escapeXml(describe(x))}</title></rect>`);
  }

  return frame({ width, height, label, body: parts.join('') });
}

/** Columns per tick: bars is [{ x, value, title }]. */
function columnChart({ bars, xMax, label, color, width = 1040, height = 200 }) {
  const margin = { left: 40, right: 14, top: 18, bottom: 26 };
  const plotWidth = width - margin.left - margin.right;
  const plotHeight = height - margin.top - margin.bottom;
  const top = niceMax(Math.max(0, ...bars.map(bar => bar.value)));
  const slots = Math.max(xMax, 0) + 1;
  const slot = plotWidth / slots;
  const barWidth = Math.min(24, Math.max(slot - 2, 1));
  const sx = x => margin.left + x * slot + slot / 2;
  const sy = y => margin.top + plotHeight - (y / top) * plotHeight;
  const parts = [];

  for (const tick of axisTicks(top)) {
    const y = sy(tick);
    parts.push(`<line class="grid" x1="${margin.left}" x2="${width - margin.right}" y1="${y}" y2="${y}"/>`);
    parts.push(`<text class="axis" x="${margin.left - 6}" y="${y + 4}" text-anchor="end">${formatTick(tick)}</text>`);
  }
  for (const tick of xTicks(xMax, 12)) {
    parts.push(`<text class="axis" x="${sx(tick)}" y="${height - 8}" text-anchor="middle">${tick}</text>`);
  }
  const peak = Math.max(0, ...bars.map(bar => bar.value));
  for (const bar of bars) {
    if (bar.value <= 0) continue;
    const y = sy(bar.value);
    const x = sx(bar.x) - barWidth / 2;
    parts.push(`<path fill="${color}" d="${roundedBarPath(x, y, barWidth, sy(0) - y, 4, 'up')}"/>`);
    // Label only the peak tick(s); the axis, tooltip and table carry the rest.
    if (bar.value === peak) {
      parts.push(`<text class="value" x="${sx(bar.x)}" y="${y - 5}" text-anchor="middle">${bar.value}</text>`);
    }
    parts.push(`<rect class="hit" x="${sx(bar.x) - slot / 2}" y="${margin.top}" width="${slot}" `
      + `height="${plotHeight}"><title>${escapeXml(bar.title)}</title></rect>`);
  }
  return frame({ width, height, label, body: parts.join('') });
}

/**
 * Horizontal stacked bars, one row per entity. rows is
 * [{ label, segments: [{ name, value, color }] }] with segments in legend order.
 */
function stackedBarChart({ rows, label, width = 1040 }) {
  const rowHeight = 20;
  const rowGap = 14;
  const margin = { left: 70, right: 46, top: 6, bottom: 6 };
  const height = margin.top + margin.bottom + rows.length * (rowHeight + rowGap) - rowGap;
  const plotWidth = width - margin.left - margin.right;
  const max = Math.max(1, ...rows.map(row => row.segments.reduce((sum, s) => sum + s.value, 0)));
  const parts = [];

  rows.forEach((row, index) => {
    const y = margin.top + index * (rowHeight + rowGap);
    parts.push(`<text class="axis row-label" x="${margin.left - 8}" y="${y + rowHeight / 2 + 4}" text-anchor="end">${escapeXml(row.label)}</text>`);
    const visible = row.segments.filter(segment => segment.value > 0);
    const total = visible.reduce((sum, segment) => sum + segment.value, 0);
    let x = margin.left;
    visible.forEach((segment, segmentIndex) => {
      const isLast = segmentIndex === visible.length - 1;
      // A 2px surface gap separates adjacent segments.
      const segmentWidth = Math.max((segment.value / max) * plotWidth - (isLast ? 0 : 2), 1);
      const path = isLast
        ? roundedBarPath(x, y, segmentWidth, rowHeight, 4, 'right')
        : `M${x},${y}h${segmentWidth}v${rowHeight}h${-segmentWidth}Z`;
      parts.push(`<path fill="${segment.color}" d="${path}"><title>${escapeXml(
        `${row.label}: ${segment.value} ${segment.name} (${Math.round((segment.value / total) * 100)}%)`,
      )}</title></path>`);
      x += segmentWidth + (isLast ? 0 : 2);
    });
    parts.push(`<text class="value" x="${x + 6}" y="${y + rowHeight / 2 + 4}">${total}</text>`);
  });
  return frame({ width, height, label, body: parts.join('') });
}

module.exports = { columnChart, legend, lineChart, niceMax, stackedBarChart };

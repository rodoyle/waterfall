// axis.test.js — `bun test`
//
// Gates the front-end frequency axis: sigproc streams 2 MS/s centred on 915 MHz,
// so a bin must map to a real RF frequency and the plot must carry MHz labels.

import { expect, test } from "bun:test";
import {
  applyMetaToConfig,
  autoIntensityRange,
  axisFromMeta,
  axisLabels,
  binToHz,
  formatHzLabel,
  hzToBin,
  rowAxis,
  rowAxisState,
} from "./axis.js";

const CENTER = 915_000_000;
const RATE = 2_000_000;
const BINS = 256;

test("bins map to an absolute span centred on the RF centre frequency", () => {
  const perBin = RATE / BINS;
  // Bin centres carry a half-bin offset, so the extremes are not the edges.
  expect(binToHz(0, BINS, CENTER, RATE)).toBeCloseTo(
    CENTER - RATE / 2 + perBin / 2,
    3,
  );
  expect(binToHz(BINS - 1, BINS, CENTER, RATE)).toBeCloseTo(
    CENTER + RATE / 2 - perBin / 2,
    3,
  );

  // Full sweep: monotonic, and spanning the sample rate.
  let previous = -Infinity;
  for (let b = 0; b < BINS; b++) {
    const hz = binToHz(b, BINS, CENTER, RATE);
    expect(hz).toBeGreaterThan(previous);
    previous = hz;
  }
  const span =
    binToHz(BINS - 1, BINS, CENTER, RATE) - binToHz(0, BINS, CENTER, RATE);
  expect(span).toBeCloseTo(RATE - perBin, 3);
});

test("the middle of the band is the centre frequency within one bin", () => {
  const middle = binToHz(BINS / 2, BINS, CENTER, RATE);
  expect(Math.abs(middle - CENTER)).toBeLessThanOrEqual(RATE / BINS);
  // And the inverse mapping round-trips the bin number.
  for (const b of [0, 1, 128, 255]) {
    expect(
      hzToBin(binToHz(b, BINS, CENTER, RATE), BINS, CENTER, RATE),
    ).toBeCloseTo(b, 6);
  }
});

test("labels span 914.000-916.000 MHz around the 915 MHz centre", () => {
  expect(formatHzLabel(binToHz(0, BINS, CENTER, RATE))).toBe("914.004 MHz");
  expect(formatHzLabel(binToHz(255, BINS, CENTER, RATE))).toBe("915.996 MHz");
  expect(formatHzLabel(CENTER)).toBe("915.000 MHz");
  expect(formatHzLabel(24_000)).toBe("24.000 kHz");
  expect(formatHzLabel(500)).toBe("500.0 Hz");
});

test("axis metadata is absolute and forces the linear scale", () => {
  const derived = axisFromMeta({
    center_hz: CENTER,
    sample_rate_hz: RATE,
    source: "vita49",
  });
  expect(derived.freqMin).toBe(CENTER - RATE / 2);
  expect(derived.freqMax).toBe(CENTER + RATE / 2);
  expect(derived.absoluteAxis).toBe(true);
  expect(derived.freqScale).toBe("linear");

  // A live config that had log selected must be forced back to linear.
  const config = { freqScale: "log", centreLabel: "x" };
  applyMetaToConfig(config, {
    center_hz: CENTER,
    sample_rate_hz: RATE,
    source: "vita49",
  });
  expect(config.freqScale).toBe("linear");
  expect(config.freqMin).toBe(914_000_000);
  expect(config.freqMax).toBe(916_000_000);
  expect(config.centreLabel).toBe("x");
});

test("labels are MHz on an absolute axis and span the configured range", () => {
  const config = axisFromMeta({ center_hz: CENTER, sample_rate_hz: RATE });
  const labels = axisLabels(config, 5);
  expect(labels.map((l) => l.text)).toEqual([
    "914.000 MHz",
    "914.500 MHz",
    "915.000 MHz",
    "915.500 MHz",
    "916.000 MHz",
  ]);
  expect(labels.map((l) => l.fraction)).toEqual([0, 0.25, 0.5, 0.75, 1]);
});

test("a baseband-only source keeps the relative Hz axis", () => {
  const derived = axisFromMeta(
    { source: "synthetic" },
    { centerHz: 0, sampleRateHz: 48_000 },
  );
  expect(derived.absoluteAxis).toBe(false);
  const labels = axisLabels(
    { ...derived, freqMin: 0, freqMax: 24_000, absoluteAxis: false },
    3,
  );
  expect(labels.map((l) => l.text)).toEqual(["0.0 Hz", "12000 Hz", "24000 Hz"]);
});

test("auto range fits the quiet live band so structure is visible", () => {
  // Two rows in the measured live range: mostly at the floor, peaks ~-85.
  const quiet = new Float32Array(4096).fill(-140);
  for (let i = 0; i < 400; i++) quiet[100 + i * 7] = -95 + i * 0.02;
  quiet[512] = -85.2;
  const range = autoIntensityRange([quiet, quiet]);
  expect(range).not.toBeNull();
  expect(range.max).toBeCloseTo(-81.2, 1); // -85.2 + 4 dB margin
  expect(range.min).toBeCloseTo(-144, 1); // -140 - 4 dB margin
  // The span must cover the signal, not the old fixed [-100, 0] window.
  expect(range.max - range.min).toBeGreaterThan(50);
});

test("auto range never returns a degenerate or out-of-bounds window", () => {
  // Flat feed: the minimum span keeps the colour scale meaningful.
  const flat = new Float32Array(64).fill(-100);
  const flatRange = autoIntensityRange([flat]);
  expect(flatRange.max - flatRange.min).toBeGreaterThanOrEqual(12);

  // Clamped to the display limits.
  const loud = new Float32Array([0, -160, -3]);
  const loudRange = autoIntensityRange([loud]);
  expect(loudRange.min).toBeGreaterThanOrEqual(-160);
  expect(loudRange.max).toBeLessThanOrEqual(0);

  // Nothing usable.
  expect(autoIntensityRange([])).toBeNull();
  expect(autoIntensityRange([new Float32Array([NaN, Infinity])])).toBeNull();
});

test("a row that declares its own centre wins over the feed-wide value", () => {
  // The feed claims 915 MHz; this row was captured at 145 MHz during a sweep.
  // Using the feed-wide value here would mislabel it by 770 MHz.
  const claim = rowAxis({ center_hz: 145_000_000, sample_rate_hz: 10_000_000 });
  expect(claim).not.toBeNull();
  expect(claim.centerHz).toBe(145_000_000);
  expect(claim.sampleRateHz).toBe(10_000_000);
});

test("a row with no frequency claim reports none instead of guessing", () => {
  // null must never be turned into the /meta centre by this helper: the caller
  // needs to know the axis is approximate, not be handed a plausible number.
  expect(rowAxis({ sample: 0, bins: [] })).toBeNull();
  expect(rowAxis(null)).toBeNull();
  expect(rowAxis({ center_hz: null, sample_rate_hz: null })).toBeNull();
  expect(rowAxis({ center_hz: 0, sample_rate_hz: 0 })).toBeNull();
  expect(rowAxis({ center_hz: 915e6 })).toBeNull(); // rate missing
  expect(rowAxis({ center_hz: NaN, sample_rate_hz: 2e6 })).toBeNull();
});

test("a history spanning one declared centre is exact", () => {
  const state = rowAxisState([915e6, 915e6, 915e6]);
  expect(state.retuned).toBe(false);
  expect(state.approximate).toBe(false);
  expect(state.claimed).toBe(3);
  expect(state.centers).toEqual([915e6]);
});

test("a retune in view is reported as approximate, not drawn as one band", () => {
  // Two dwells stacked in the same waterfall: truthful only if disclosed.
  const state = rowAxisState([145e6, 145e6, 433e6, 433e6]);
  expect(state.retuned).toBe(true);
  expect(state.approximate).toBe(true);
  expect(state.centers).toEqual([145e6, 433e6]);
});

test("one undeclared row makes the whole axis approximate", () => {
  const state = rowAxisState([915e6, null, 915e6]);
  expect(state.approximate).toBe(true);
  expect(state.retuned).toBe(false); // no contradiction, just an unknown
  expect(state.claimed).toBe(2);
});

test("an empty or missing history claims nothing and hides nothing", () => {
  expect(rowAxisState([])).toEqual({
    approximate: false,
    retuned: false,
    claimed: 0,
    centers: [],
  });
  expect(rowAxisState(undefined).approximate).toBe(false);
});

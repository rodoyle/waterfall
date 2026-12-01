
# OrbWeaver UI — Frontend brief

Competitive/reference notes for a front-end developer. Focus: **routable views, components, controls**. Analytics/DSP out of scope.

## Product shells

| Shell | Suggested route | Role |
| --- | --- | --- |
| Web signal analyzer | `/analyzer` | Spectrum + waterfall triage (focus on survey) |
| Web Rx/Tx | `/ham` | Net operations for amature bands (RX + TX) similar to SDR++ |
| Web DVR | `/dvr` | Remote replay, routing, detector config |
| Intercepts| `/intercepts`| Essentially a view over a lanceDB instance of capture recordings
| Sensor overview | `/sensors` | Map of node positions |
| GeoServer | `/geo` | Map / TDOA–FDOA geolocation (requires 2+ RX) |
| Agent | `/herdr` | Pass through to herdr webGUI for background task orchestration |
| HexEditor | `/hex` | Map / TDOA–FDOA geolocation (requires 2+ RX) |
| Synth | `/synth` | Synthetic, Augmented data generator |

Note - heavy use of HTMLCanvas, WebGL, WebSockets, Wasm, and serverside rendering likely required
to achieve competitive performance with C++/Qt desktop applications

## Shared chrome
- **AppBar:** logo, live / record / offline, backend health 
- **LeftNav:** receivers, detectors, DVR, intercepts, map, plugins, settings
- **StatusBar:** IBW, center freq, sample rate, disk, C2 health
- **RightRail (optional):** flags/markers 

## Native workspace (`/analyzer`)

| Region | Component | Notes |
| --- | --- | --- |
| Top | `SpectrumPlot` | PSD, shared freq axis |
| Mid | `WaterfallPlot` | Time × freq, detection boxes (server should provide detection boxes) |
| Bottom (tabs) | `InterceptTable` \| `IqPane` \| `BitBreakout` | Operator picks |

Loop: waterfall energy → `DetectionBox` → intercept row → audio / bit breakout / map.

## Components

- Plots: `SpectrumPlot`, `WaterfallPlot`, `WaveformPlot`, `ConstellationPlot`, `BitBreakout` (hex + bit raster)
- Overlays: `FreqPin` (green flags on freq axis), `DetectionBox`, `ChannelBar`, `MaskOverlay`, `AnnotationLabel`, `AllocationOverlay`
- Data: `InterceptTable`, `AttachmentChip`, `SensorList` / `ReceiverCard`, `DetectorList`, `MeterStack`
- Web: `CitadelNetworkView`, `TaskingPanel`, `DvrTimeline`
- FHSS: `DemodulatedOscilliscope`, `DemodRaster` 

`FreqPin` ≠ detection boxes.

## Controls (operator, not DSP)

- Global: play/pause, record, center/span/IBW/RBW, ref level, colormap, receiver select
- Plots: zoom/pan, click to tune or pin, drag box to zoom or ad-hoc detector, click box → table row
- Detectors: toggle, threshold; OmniSIG start/stop/config
- Remote: detector CRUD on web DVR; Citadel tasking over websocket

## IA
App
├── AppBar
├── LeftNav
├── Main
│ ├── /workspace
│ ├── /analyzer
│ ├── /dvr
│ ├── /intercepts
│ ├── /sensors
│ ├── /citadel
│ └── /geo
├── RightRail
└── StatusBar

## Views under a moving centre frequency (decided 2026-12-01)

A live PSD/waterfall is a **dwell** view: it is truthful only while the centre
frequency holds still. During a wide-band survey — or any time the RF centre is
stepping rapidly — the live spectrogram is not the right UI, and making it chase
the retune does not fix it. It just lies more precisely, one row at a time.

Five rules, in the order they have to be implemented:

1. **A plot may only draw a row at that row's own centre.** Today `/meta` carries
   one centre for the whole feed and rows carry none, so the axis is retroactively
   wrong for every row already drawn when the centre steps. Structural fix: each
   row carries `center_hz` and `sample_rate_hz`; `/meta` degrades to feed health
   (producer, freshness, loss counters). Without this no other rule can be honest.

   **Implemented** (`RowDto`/`SweepEntry` carry `center_hz`/`sample_rate_hz`,
   `axis.js:rowAxis`/`rowAxisState`, readout says `axis approx` or `retuned: A → B`).
   Two limits are deliberate and stay: the web tier **never** back-fills a missing
   per-row centre from `/meta`, because that would manufacture a claim the producer
   did not make; and the consumer's centre is a *declaration* (its `--center-freq`),
   not a readback, so a retune it was not told about still goes undetected until
   something that knows the applied centre starts filling the field. Rules 2, 3 and
   5 remain unbuilt.
2. **The waterfall is segmented per dwell, not scrolled across retunes.** When the
   centre changes, close the current panel and open a new one labelled with its own
   centre and span. Never relabel a finished panel to the new centre.
3. **A survey is a different plot, not a wider waterfall.** Fixed absolute axis
   spanning the surveyed range, accumulating per-bin **max-hold** (peak) and
   **occupancy %** (fraction of dwells above threshold). Resolution stays honest:
   dwells do not overlap, so unobserved gaps are drawn as gaps.
4. **Never fabricate coverage.** No interpolation across a retune, no stretching a
   2 MS/s dwell to fill the surveyed range, no holding the last frame while the
   radio is elsewhere. A gap is the correct rendering of "not observed".
5. **When the centre changes faster than the display can label it, drop the live
   spectrogram.** Show the sweep schedule (dwell list, range, cadence) plus the
   occupancy view. This is the honest answer to "not the most appropriate UI",
   and it is a mode the operator should not have to infer.

Consequence for the StatusBar: under a sweep it shows the **surveyed range plus the
current dwell**, not a single centre with a ± span. A single centre there is the
same lie in miniature.

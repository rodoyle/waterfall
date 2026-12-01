# Multicast Migration — Cilium overlay, LAN gateway, IGMP exports

**Plan file:** `docs/plans/multicast-migration.md`
**Status:** Draft — **four decisions taken 2026-11-25**, see "Decisions" below.
Not started. Phase 0 must complete before Phase 1 begins.
**Ownership (decided):** the cluster CNI migration belongs to **infra**. The UDP
gateway is best run as a **sigproc** service. **This repo** owns only its own
manifests (the waterfall backend/consumer) and coordinates with both; it does not
write into the other two work trees.

## Why this exists

The additive multicast path documented in `deploy/README.md` works, but the
frames arrive twice on the wire. The duplicate is **not** in the application:
`sigproc`'s collector emit record is 1:1, and a passive capture shows the two
copies are byte-identical with the same source MAC, same VRT counter, same TTL.
The mechanism is a **dual-homed sender**: `rpi-four-2` has `eth0`
(`192.168.0.55`) and `wlan0` (`192.168.0.54`) on the same L2, so the same frame
arrives on both footholds and an L2 device re-injects it onto the wire. Unicast
is unaffected and never duplicates.

This plan removes the dual-homed sender entirely by moving the multicast source
into the cluster overlay and egressing to the LAN through a single-homed gateway.

## Verified against the Cilium documentation

Checked before writing this up, because the plan hinges on them:

| Claim in the plan | Verified |
|---|---|
| Multicast is a supported Cilium feature | **Yes, but BETA** — "This is a beta feature" |
| Requires VXLAN mode | **Yes** — "assumes Cilium is configured with vxlan mode, which is required" |
| Kernel >= 6.0 AArch64, >= 5.10 AMD64 | **Exactly correct** |
| `cilium config set multicast-enabled true` | **Correct command** |
| `cilium multicast add --group-ip <G>` | **Correct** — adds all nodes as subscribers |
| `cilium multicast list subscriber --all` | **Correct** |
| IPsec must be disabled | **Correct** — "does not work with ipsec encryption" |

Two documented limitations the plan does not mention:

- **Group/subscriber state is imperative, not declarative.** "The operation needs
  to be done on each CiliumNode." There is no CRD to pin in Git. A node that
  joins or reboots loses its membership until the command is re-run.
- **Cilium multicast is not a multicast *router*.** It delivers within the
  overlay; it does not forward to a physical LAN. That is exactly why Phase 2
  needs a gateway, and the plan is right to separate them.
## Phase 0 — Identify the L2 copier (decided: this comes first)

The duplicate is a LAN device copying the frame, not an application defect. Identify
what causes the copy **before** spending a CNI migration to work around it — either
by naming the device, or by a single-variable test on the sender (step 2 below). A
config change on one device may fix the duplicate outright, and it establishes
whether the dual-homed sender is the sole trigger.

**Authoritative record:** `infra`'s `docs/plans/multicast-duplicate-phase0.md`
(commits f8bedbb, 5125567). It owns the gate, the evidence table and the runbook rule. This
file is the cross-repo summary — where the two disagree, that document wins.

1. Use the frame-identity tooling (`scripts/diag/mcast_frame_identity.py` in
   `infra`) to capture on the wired segment and confirm the duplicate headers.
2. **Cheapest decisive test — single-home the sender, before any inventory.** Take
   the wireless foothold down on `rpi-four-2` and re-run `mcast_duplicate_timing.py`
   at the wired receiver. One variable, nothing else changed. Use infra's interlock,
   `scripts/rpi-wlan-down-ab.sh`, which requires `--apply`
   and `--i-confirm-stream-egress-eth0`, prints three checks, then restores the host.
   - `copies_per_packet == 1.0` → the copier needs the wireless foothold in order
     to put a second copy on the wire. That names the *class* of device (an L2
     bridge joining the wireless copy onto the wired segment) and, more usefully,
     proves the plan's own fix works: a single-homed source does not duplicate.
   - still `2.0` → the copier is on the wired segment itself, and the inventory
     walk below stops being optional. **A `2.0` is a null result, not a clearance
     of any AP** — it says this foothold is not the trigger, nothing more.

   Operating constraints, from infra (2026-12-01), because `wlan0` is **live, not
   dormant**: it is associated (`-32 dBm`), holds `192.168.0.54/24` by DHCP, and has
   answered ICMP when `.55` was dead. The test removes a working path.
   - It is **not** carrying this stream: the collector pins egress with
     `IP_MULTICAST_IF = 192.168.0.55` (eth0), and per-source attribution has never
     reported a `.54` source across collector restarts. If eth0's route died, sends
     would fail rather than silently migrate to `wlan0`.
   - Run it in a **Ready window only**. On 2026-11-25 the node's failure signature
     was pod-network operations failing (DNS to CoreDNS, image pulls, sandbox
     create/delete) while `hostNetwork` workloads kept running — so an odd result
     means "check pod-network health on that node" before "the copier is odd".
   - The window needs approval from the human, and must not overlap an RF sweep
     window: sigproc drives the channelizer on the same node, so a `wlan0` change
     mid-sweep would confound both experiments at once.

   **Attempted 2026-12-01 — BLOCKED, and this is not a null result.** The window was
   opened and the change could not be applied: infra has no way to bring the
   interface down from outside the host, so it needs a `NET_ADMIN` pod scheduled on
   `rpi-four-2`, and that pod sat Pending for 60 s while the node reported
   `Ready=True` and answered the kubelet. The node then went `Ready=Unknown`.
   `wlan0` was verified still up afterwards, so the hypothesis is **untested, not
   disproved**. Baseline `2.0` (70,511 received / 35,256 distinct) and a second
   baseline `1.9997` (69,769 / 34,889) three minutes later — read the second as a
   *reproducibility check on the measurement*, never as evidence against the
   hypothesis, because nothing was changed.

   Two routes, both needing sign-off above a session. **Decided 2026-12-01: route 1,
   and the probe does not re-run until the node can start a pod** — no second attempt
   into the same failure, and a `Ready` label alone is not sufficient evidence that it
   can.
   1. **Fix the host first.** A `Ready` label here does not mean the node can start
      a pod. This is the same stall that has been breaking sigproc's deployments all
      night (pods Pending, Terminating pods that will not die, image pulls and
      sandboxes failing while `hostNetwork` workloads keep running), so it is a
      node-level defect, not a probe problem. `infra`'s
      `scripts/diagnose-rpi-node.sh` collects what would explain it
      (undervoltage/throttle, containerd journal, PSI). Until it is addressed, **any
      pod-based experiment on that node is unreliable** — this is now a prerequisite
      for more than the copier.
   2. **Or the operator runs `scripts/rpi-wlan-down-ab.sh` directly on the node.**
      Same single change, no kubelet involved, keeps the
      `--i-confirm-stream-egress-eth0` interlock, prints its three preflight checks,
      and self-restores with `ip link set wlan0 up`. This is what the script was
      written for. Kept as the fallback rather than deleted: if the host defect turns
      out to be hardware or power with no quick fix, this is how the copier question
      still gets answered.

   **This also blocks Phase 1 independently of Phase 0.** A node that cannot start a
   pod is not a node to migrate a CNI on, so the host defect is a prerequisite for the
   overlay work as well. It must not be recorded as "probe blocked, proceed anyway".

   **Diagnosis (operator ran the diag bundle on the node, 2026-12-01T060916Z).** The
   fault is directional and is not load, power, SD card or the runtime: `throttled=0x0`,
   43.3 °C, 0 OOM, 0 failed units, conntrack 232/131072, eth0 rx errors 0. But
   `eth0` **transmits and does not receive** — 0/10 to `.55` from a wired node on
   another switch port while `.48` answers at 0.066 ms from the same pod, and `.54`
   (wlan0) answers 10/10. Everything else observed is downstream of that: kubelet
   `:10250` unreachable, image pulls that can never complete (inbound responses),
   pod DNS failures, sandboxes that never start, and lease loss giving the
   `Ready=Unknown` flapping. `hostNetwork` egress kept working throughout, which is
   why the RF stream never looked broken.

   Two traps closed, do not re-open them:
   - The 6,263 CIFS `reconnect tcon failed rc=-11` lines are **not** a storage fault.
     `\\192.168.0.77` is up (3/3 ping, tcp/445 open from another host); the Pi is not
     receiving the replies.
   - The switch port is exonerated — it was swapped and the loss followed the host.

   **Unresolved: physical cable/PHY versus L2 delivery.** The cheap discriminator is
   link speed/duplex, the eth0 rx counter delta across a 10-ping test, and the
   switch's MAC table entry for `.55`, all before swapping the cable. My reason for
   asking: `.54` and `.55` are in the same L2, so a bridging device advertising
   `.55`'s MAC would send its unicast traffic to the wrong port while IGMP-snooped
   multicast still reached the Pi — the same device class as the copier, and it would
   explain both faults from one cause. If rx counters are clean and the switch is
   delivering to that port, a new cable changes nothing.

   **The reading is fixed before the measurement runs**, so the result cannot be
   argued after the fact. Read-only operator block (no writes, no interface change):
   `ethtool eth0` speed/duplex, `/sys/class/net/eth0/statistics/rx_*` before and
   after a 10-ping test, `ethtool -S eth0` error counters, and the switch's MAC
   table entry for `192.168.0.55`.
   - `rx_packets` does **not** increase during the ping **and** the switch has `.55`
     on a different port → frames go to the wrong port. L2 delivery, not the cable.
   - `rx_packets` **does** increase while replies never arrive → frames arrive and
     are eaten by the host or the L2 (host stack / duplicate MAC). Not the cable.
   - rx CRC/FCS/length errors climb, or the link is at 100 Mb / half duplex → cable
     or PHY, one bad direction, and the cable swap is the right next move.

   If this convicts a bridging device, **Phase 0 collapses into one LAN fix**: the
   same device explains the duplicate frames and the unreachable `.55`, and the CNI
   migration's premise changes with it.
3. **Conditional on step 2 returning `2.0`:** walk the LAN for a device with both a
   wireless and a wired foothold in this L2: an AP in WDS/repeater mode, a mesh node
   with both backhauls live, or an extender with an Ethernet port. IGMP snooping and
   a querier should be present.
4. Identify the device by name, model and port.
5. **Gate (owned by `infra`; amended 2026-12-01 in their `5125567`):** the
   copier is identified by name, model and port, **or** step 2 returned `1.0`
   (which identifies its class and proves the fix) — and one of these is true:
   - **(a)** a change on that device, **or single-homing the sender (step 2)**,
     makes `copies_per_packet` 1.0 at the wired receiver — then the duplicate is
     fixed at the device and Phases 1-3 are reassessed, possibly cancelled; or
   - **(b)** the device is proven NOT to be the sole trigger — then Phase 1
     proceeds.

   Both are measurable with `scripts/diag/mcast_duplicate_timing.py` and
   `scripts/diag/mcast_frame_identity.py`, already committed in `infra`.
   `copies_per_packet == 1.0` is the pass condition; nothing else counts.

## Phase 1 — Cilium multicast

Migrate K3s from Flannel to Cilium VXLAN, then prove pod-to-pod multicast before
adding gateway complexity.

1. Verify node prerequisites: kernel >= 6.0 on Raspberry Pi (AArch64), >= 5.10 on
   AMD64; IPsec encryption disabled on the multicast path.
2. Reconfigure K3s with `--flannel-backend=none --disable-network-policy`, install
   Cilium in VXLAN mode, confirm with `cilium status`.
3. `cilium config set multicast-enabled true`; register the group with
   `cilium multicast add --group-ip <OVERLAY_GROUP>`.
4. Confirm group and subscriber state on all nodes with
   `cilium multicast list subscriber --all`.
5. **Keep unicast alive through Phase 1 (decided).** Do NOT remove `hostNetwork`
   yet. Run the Cilium overlay alongside the existing hostNetwork unicast path
   until the overlay is proven byte-identical on the same stream. Removing
   `hostNetwork` from the capture pod and the backend is a separate, later step
   gated on that proof.
6. **Per-node multicast state must be a DaemonSet from Git, not a `cilium` CLI run
   (infra owns this, and it is a precondition for the cutover, not a follow-up).**
   Group membership is imperative and per-node with no CRD to pin. On this cluster
   that is not hypothetical: `rpi-four-2` went NotReady three times in one night,
   so a node reboot silently loses membership and no Git pin notices. Build a
   DaemonSet (or a boot Job) that reconciles the group and subscribers from a
   committed manifest, and prove it re-applies after a node restart.
7. **Gate:** the waterfall backend receives VITA49.2 data and context packets from
   the capture pod over the Cilium overlay; the DaemonSet has survived a node
   restart with membership intact; measure Pi egress bandwidth as subscribers are
   registered.

## Phase 2 — Multus and gateway

Deploy a dual-homed gateway bridging overlay multicast to the physical LAN and
proxying VITA49.2 control traffic.

> **Named exception — the gateway is dual-homed BY DESIGN.** It carries a Multus
> LAN attachment plus Cilium for the overlay. That is deliberate and correct.
> The accidental dual-home on `rpi-four-2` (eth0 `.55` and wlan0 `.54` on the same
> subnet) is what we are removing. Do not "fix" the gateway's dual-home later; it
> is the mechanism, not the defect.

1. Install Multus; add a `NetworkAttachmentDefinition` (macvlan or bridge) on the
   physical LAN NIC.
2. Deploy the gateway as single-replica `Recreate` to prevent duplicate LAN frames.
3. Data plane cluster→LAN: static kernel multicast routing via SMCRoute
   (`mgroup`/`mroute`), sender TTL >= 2.
4. Byte-preserving UDP relay as fallback if the eBPF datapath conflicts with
   kernel multicast forwarding. Join `<OVERLAY_GROUP>`, forward VRT unchanged to
   `<LAN_GROUP>`.
5. Control plane LAN→cluster: dedicated unicast UDP listener; forward commands to
   the capture pod's ClusterIP. **Security constraint:** the capture service's
   `POST /config` has no authentication today (recorded as a known limitation in
   sigproc's `docs/plans/sweep-controller.md`, whose non-goal is "no
   unauthenticated mutation endpoint"). The gateway must not widen that exposure
   or become a second unauthenticated mutation path. Authenticate at the gateway,
   or keep the control plane read-only until capture authenticates.
6. Single-controller lease: one writer for frequency mutation, everyone else
   receive-only.
7. CubicSDR device string:
   `addr=<LAN_GROUP>,port=<DATA_PORT>,ctrl_addr=<GATEWAY_LAN_IP>,ctrl_port=<CTRL_PORT>`.
8. **Gate:** CubicSDR receives live IQ; retune acknowledged; waterfall backend
   stays connected.

## Phase 3 — IGMP and exports

1. Static export on the gateway over an allowlist of `(overlay, LAN)` tuples.
2. Inspect LAN switch for IGMP snooping and a querier; prune correctly.
3. Expose gateway telemetry counters.
4. **Gate:** 10-minute sustained capture with both the cluster waterfall and the
   desktop CubicSDR subscribed; zero unattributed VRT gaps; disabling the gateway
   affects only desktop clients.

## Guardrails

- Do not use Cilium Egress Gateway — it is for unicast egress, not group forwarding.
- No bidirectional multicast. Only VITA49.2 unicast commands/replies cross LAN→cluster.
- Pin images and CNI manifests; provide a reproducible teardown/rollback script.
- Separate packet loss from buffer loss in logs; keep the "gaps vs drops" distinction
  the consumer already reports.

## Risks this plan carries — read before approving

1. ~~It is a cutover, not an additive change.~~ **Mitigated by decision:** the
   unicast path stays alive through Phase 1 and `hostNetwork` is removed only
   after the overlay is proven byte-identical. The additive guarantee is
   preserved, so a failed overlay cannot take the RF stream down.
2. **Beta feature on a live RF path.** Cilium's own docs say beta. **Accepted by
   decision**, on the condition that the unicast path is retained — a beta failure
   degrades to the current working path instead of an outage. If that condition is
   ever dropped, this acceptance lapses with it.
3. **The plan does not remove the L2 copier.** It removes the *dual-homed sender*,
   which is the likely trigger. That is not the same as proving the copier is
   gone. If the copier is an AP/WDS repeater that re-injects on its own, it will
   duplicate the gateway's frames too. Phase 3's gate would catch it, but the plan
   should test the sender first: single-homing it (Phase 0 step 2) costs one interface
   down and either removes the duplicate outright or proves the copier lives on the
   wired segment. Naming the device is only required in that second case.

   **A green probe does not retire this risk.** `copies_per_packet == 1.0` shows that
   a single-homed source does not duplicate *on this L2*. It does not show the copier
   has stopped duplicating other traffic — a second source, the Phase 2 gateway
   included, could still be duplicated, and nothing in Phase 0 would notice. Only
   Phase 3's zero-unattributed-gaps gate catches that. Do not close this risk on a
   `1.0`; it stays flagged.
4. **Imperative multicast state.** `cilium multicast add` is per-node and not
   declarative. A node reboot or join silently loses membership. The guardrail
   "pin in version control" cannot be met without a DaemonSet/Job that re-applies
   it on boot.
5. **macvlan is the wrong default for a dual-homed gateway.** macvlan on the host
   NIC prevents host↔pod traffic on that interface and has known multicast
   caveats. `ipvlan` or a bridge is usually the safer attachment for a multicast
   egress. The plan allows "macvlan or bridge" but does not say which to prefer.
6. ~~**Kernel >= 6.0 on the Pi is a hard gate.**~~ **Answered by infra
   2026-12-01: it passes.** `rpi-four-2` runs `6.18.34+rpt-rpi-v8` (arm64). All
   Ready nodes pass: med-laptop-1/2 and sab-laptop-1 at 6.8.0, rpi-four-1 at
   6.12.62. The one exception is `jetson-1` at `4.9.337-tegra` — NotReady and
   cordoned, so outside the pool today, but it can never join a multicast-capable
   overlay if it is returned to service. That is a **constraint, not a blocker**.

## Decisions taken (2026-11-25)

1. **Rollback path: keep unicast alive through Phase 1.** The overlay runs
   alongside the existing hostNetwork unicast path until it is proven
   byte-identical. `hostNetwork` is removed only after that proof. The additive
   guarantee in `deploy/README.md` stays true.
2. **Order of work: identify the L2 copier first.** Phase 0 precedes Phase 1. If a
   change on the named device removes the duplicate, reassess whether the CNI
   migration is needed at all.
3. **Beta risk: accepted, conditional on the unicast path being retained.** A beta
   regression must degrade to the working path, not to an outage. If the unicast
   path is dropped, this acceptance lapses.
4. **Ownership: infra owns the CNI migration; the UDP gateway is a sigproc
   service; this repo owns its own manifests and coordinates.** No session writes
   into another's work tree.

## Still open

- **Phase 0 sign-off is infra plus the human.** Sigproc declined to sign its own
  prerequisite. If the copier turns out to be the sole cause, "duplicate fixed"
  may make Phases 1-3 unnecessary — that decision needs the human, not a session.
- **Naming the copier was never a blocking prerequisite, and it is no longer the
  first step either.** A LAN inventory is one route to the answer; single-homing the
  sender (Phase 0 step 2) is a cheaper one that tests the plan's own fix. Both
  belong to infra and the human. This repo was over-weighting the inventory: it is
  a suspect list for a device class, not a gate.
- **Gateway placement is deferred to Phase 2 scheduling.** Sigproc will take the
  recommendation when Phase 2 is actually scheduled; deciding it now would be
  guessing at a design not yet reached. Sigproc would rather reuse this repo's
  VITA49 framing (`src/consumer.rs`, `src/vita49.rs`) than duplicate it.
- **Per-node multicast reproducibility is owned by infra** (offered and accepted),
  and must be built as a DaemonSet reconciled from Git, not a `cilium` CLI run.
  This is a precondition for the Phase 1 cutover, not a follow-up.

### Measurement precondition for sigproc's runbook

Sigproc's proof method reads per-source counter deltas across two `/stats`
samples, and its premise is that the multicast socket port and membership survive
a collector restart. With Cilium's per-node imperative membership, that premise is
false unless a re-apply runs first. When Phase 1 lands, infra must put the
re-apply step in the runbook and tell sigproc, who will add it to the
preconditions table in sigproc's `docs/plans/unicast-retirement.md`. Any
measurement taken after a pod restart without the re-apply is measuring something
unverified.

## Not yet known

- ~~Kernel version on `rpi-four-2`~~ — **answered**: `6.18.34+rpt-rpi-v8`, gate passes
  (see Risk 6).
- Which LAN device is the L2 copier (gates Phase 3's "zero unattributed gaps").
  Phase 0 step 2 may answer the direction without ever naming it.
- ~~Whether the feed can report its own frequency per row~~ — **answered**: it can,
  the wire format carries it and the front end discloses retune/approximation
  (`docs/plans/web-ui.md`). What is still open is who fills it: the consumer can only
  declare its configured centre, so a retune it was not told about remains
  undetected until a decoded VITA49 context packet or a sweep controller supplies the
  applied centre.
- Whether the desktop CubicSDR build supports the `ctrl_addr`/`ctrl_port` device
  string as written.

# Design: safe configuration rollout

Written 27 December 2026. The model was first explored with one random seed (seed 1), which is used in no published result. The targets in section 9 were set after that exploration and before any published run. Changes made later are listed in section 11.

## 1. Problem

Configuration reaches a whole fleet faster than code does, often with fewer checks. A value can be well-formed and still do harm. Undoing it normally means sending another change, along the same path. If the change broke that path, the cure cannot arrive.

The usual answer is a timer on each node: undo the change unless somebody confirms it ("commit confirmed"). It works, but it hides a question. When a node with a new configuration stops hearing from the control plane, there are two explanations:

1. the change cut this node off, so it should go back;
2. the control plane is down for its own reasons, so going back throws away a good change, perhaps the very fix for the current incident.

From one node these look identical.

**The question:** what can a node that has lost the control plane decide alone, what does each rule cost when it guesses wrong, and can many nodes undoing things without coordination be kept from causing damage themselves?

## 2. What exists and what is different here

None of the parts are new.

| Part | Already exists in |
|---|---|
| Undo timer on the device | NETCONF confirmed commit ([RFC 6241](https://www.rfc-editor.org/rfc/rfc6241.txt)), Junos, [deploy-rs](https://github.com/serokell/deploy-rs); [Cisco Meraki](https://documentation.meraki.com/Platform_Management/Dashboard_Administration/Troubleshooting_and_Support/Troubleshooting/Behavior_during_Connection_Loss_to_Cisco_Meraki_Cloud) does it for cloud-managed fleets |
| Waves, health gates, automatic rollback | [AWS AppConfig](https://docs.aws.amazon.com/appconfig/latest/userguide/appconfig-creating-deployment-strategy.html), [Facebook Configerator](https://sigops.org/s/conferences/sosp/2015/current/2015-Monterey/printable/008-tang.pdf), [Microsoft Gandalf](https://web.eecs.umich.edu/~ryanph/paper/gandalf-nsdi20.pdf) |
| Checking the combined state of a fleet | [Statesman](https://www.cs.princeton.edu/~jrex/papers/statesman14.pdf) (two safe switch shutdowns that together cut off a rack) |
| Fail stale, open or closed per setting | [Cloudflare](https://blog.cloudflare.com/code-orange-fail-small-complete/) |
| Most of these in one tool | [NixFleet](https://github.com/arcanesys/nixfleet), from its documentation; we did not run it |

In about twenty searches we did not find two things, and they are what this project adds:

- a **measurement** of wrong undos against missed undos for different local rules when the path is lost;
- a fleet-wide safety check applied to the **undos themselves**, not only to the change.

The mechanism tried here for the first is comparison: ask nodes with and without the change, and when no such node exists, create one by letting nodes go back one after another.

## 3. The incidents behind it

- **Facebook, October 2021** ([report](https://engineering.fb.com/2021/10/05/networking-traffic/outage-details/)) and **Azure West US, July 2026** ([review ZJV6-SGG](https://azure.status.microsoft/en-us/status/history/?trackingId=ZJV6-SGG)): the repair needed the connectivity that was lost. In the Azure case a check looked at each device alone and passed.
- **Cloudflare, 18 November 2025** ([report](https://blog.cloudflare.com/18-november-2025-outage/)): a file grew past a fixed limit and the proxy crashed on it. **20 February 2026** ([report](https://blog.cloudflare.com/cloudflare-outage-february-20-2026/)): an empty value was read as "all".
- **Azure Front Door, October 2025** ([review](https://techcommunity.microsoft.com/blog/azurenetworkingblog/-/4479416)): harm appeared late, after the bad data had replaced the last known good copy.

A caution: in the Cloudflare cases the delivery path worked, and diagnosis was slow. A broken path is a real but smaller class. The test set therefore contains both kinds.

## 4. Requirements

- R1. A change that harms the nodes it reaches is contained and undone without a person.
- R2. This also holds while the control plane is unreachable, for whatever reason.
- R3. A good change reaches everybody quickly, with a faster lane for emergencies.
- R4. A control plane outage does not by itself change what nodes run once a change was accepted.
- R5. After faults end, all nodes run the same version.
- R6. A node runs only what an author signed.

**Trust.** Configuration and directives are signed. The HTTP endpoints of the test setup do not check who is calling and listen on 127.0.0.1 only: anybody who can reach them can send false reports or false load figures. A real deployment needs authenticated connections.

**Not covered.** Changes that destroy data, a node that cannot start its agent at all, nodes that lie to each other, two changes in flight at once, and schema changes that make the old version unusable.

## 5. Capacity estimate

10,000 nodes asking once a second is 10,000 small requests per second. An unchanged answer needs no new signature, only a comparison, so a few control plane processes are enough. A new directive needs one Ed25519 signature per node: about 10,000 signatures for a full wave, well under a second or two of CPU on one core. State per node is a few kilobytes. Asking four peers per second adds four small local requests per node and nothing central. The difficult part is the decision, not the volume.

## 6. Chosen design

```mermaid
flowchart LR
  A[Author] -- signed configuration --> C[Control plane]
  C -- "signed directive: trial / keep / seal" --> N1[Agent + node program]
  N1 -- report every second --> C
  LB[Load balancer view per cell] --> C
  N1 <-. "which version? well? do you hear the control plane?" .-> N2[Agents of other nodes]
```

**Two signatures.** The author signs the configuration, the control plane signs who should run it. The control plane can choose between signed versions but cannot write one.

**A node's life with a change.**

```mermaid
stateDiagram-v2
  [*] --> Settled
  Settled --> Trial: directive "trial" (old version saved first)
  Trial --> Settled: undo, alone or when told
  Trial --> Probation: directive "keep"
  Probation --> Settled: undo, alone or when told
  Probation --> Settled: time passes, or directive "seal"
```

**The control plane** releases a change to two nodes, then the rest of their cell, then more cells, then everybody. A wave passes only when its nodes report, on the new version, that they are well. Silence never passes a wave. It stops when changed nodes do clearly worse than unchanged ones, when users of a changed cell fail while others do not, or when the measured cost per request says a full cell could not carry its load. Trouble that hits changed and unchanged nodes alike pauses the rollout instead of undoing it.

**A node alone** ([`src/evidence.ts`](../src/evidence.ts)) uses four rules:

| What it sees | What it does |
|---|---|
| I am sick, nodes without the change are well | go back now |
| I hear nothing, nodes without the change hear | the change cut me off: go back |
| Nobody hears, with or without the change | the control plane is down: hold, up to a limit |
| Everybody has the change, so there is nothing to compare | go back one after another; if the first ones get better, all follow; if not, the rest stay |

Only answers given *after* the trouble began count. A node without traffic proves nothing.

**The undo right is part of the fleet's state.** While nodes may still go back alone, the fleet can end up in any mix of versions. So before a change starts, the capacity check takes the worst version each node could land on. If an earlier change makes that unsafe, the control plane first asks nodes to give up that undo right ("seal") and waits until they have.

## 7. Invariants

| | Promise | Checked by |
|---|---|---|
| I1 | A node runs only author-signed configuration, on a genuine directive | `agent.test.ts`, chaos |
| I2 | An accepted, healthy node never undoes a change because of silence alone | `agent.test.ts`, chaos |
| I3 | Without the control plane, a trial ends within the hold limit, unless nodes without the change are visibly worse | `evidence.test.ts`, chaos |
| I4 | An older directive never replaces a newer one, also across control plane restarts | `agent.test.ts`, `fleet.test.ts` |
| I5 | No mix of versions that undos can produce takes a cell below the capacity it needs, for the effects the model knows | exhaustive comparison in `fleet.test.ts`, chaos |
| I6 | A decision to stop a rollout is stored before it is acted on, and is not resumed after a crash | `fleet.test.ts`, chaos |
| I7 | The way back is on disk before the change takes effect | `agent.test.ts` |
| I8 | After faults end, all nodes run the accepted version | chaos |

"Chaos" is [`src/chaos.ts`](../src/chaos.ts): random changes, control plane crashes, agent restarts, partitions, lost messages and unrelated outages, with the promises checked every simulated second.

## 8. Failure modes

| Failure | What happens |
|---|---|
| Control plane stops during a rollout | Nodes on trial hold while others are silent too; after the restart the rollout goes on from disk |
| Control plane stops for longer than the hold limit | Nodes on trial go back; the change is offered again afterwards |
| The change overloads the control plane for everybody | **Mistaken for an ordinary outage.** Nodes hold until the limit. The plain timer is better here |
| Harm that appears after probation | Not undone locally. Needs a person |
| Harm that needs no loss of contact and appears after the rollout | People are called. Automatic rollback watches only one bake time longer |
| Peers unreachable as well | Falls back to: sick and alone, go back; silent and alone, go back when the lease ends |
| Only the cell with the change loses the control plane, for another reason | **Mistaken for harm.** Other nodes still hear the control plane, so the nodes on trial go back and the control plane undoes the rollout. Somebody has to submit it again |
| Many nodes are dead when a change is submitted | It waits if the remaining nodes could not carry their cell in the worst mix. A cell that is short anyway does not block it |
| Control plane restarts and one cell has never reported since | **New changes wait, urgent ones too**, because that cell could be running anything. Known limit |
| Someone repeats the latest directive to a node | The node believes the control plane is there and holds its trial. Needs an authenticated connection. Known limit |
| Clock steps during a trial | Durations are measured on the local clock; a jump can shorten or lengthen a trial. Accepted |

## 9. Experiments and targets

Main experiment: 20 situations (11 harmful changes, 9 good ones, some with faults), 7 policies, 10 seeds each, on a simulated fleet of 200 nodes in 10 cells that runs the real agent and control plane code. Then a smaller fleet of real processes with real sockets, disk and signatures, to check that the simulator tells the truth.

Policies are described in [`src/policy.ts`](../src/policy.ts). The strongest simple one, "cells-watchdog", has cell-by-cell waves, a cell check, automatic rollback, an undo timer, and one more local rule: undo when sick *and* cut off.

| | Target |
|---|---|
| T1 | Harm from a change is limited to one cell at any moment, for every harmful class that shows itself before the rollout ends |
| T2 | With the path broken by the change, users are served again within 60 s without a person |
| T3 | A good change reaches 200 nodes within 180 s, within 30 s in the emergency lane |
| T4 | When the control plane stops for 4 minutes during the last wave, at most a quarter of nodes undo a good change |
| T5 | No split versions after faults end, in 1,000 random histories |
| T6 | Summed over all situations, no more outage than the strongest simple policy |
| T7 | Real processes agree with the simulator on the outcome (undone or accepted) and on the order of policies |

**Metric.** "Outage seconds" is the number of failed user requests divided by the fleet's normal request rate: 10 means as much harm as the whole fleet being down for 10 s. It counts every user request from release until 700 s later, including failures that an outside fault would have caused anyway; those are listed separately.

**Outcome.** T1 to T5 met. T6 met on the 20 situations and missed on the ten held-out ones, so the simple policy is the recommendation. Details, and T7, are in the [README](../README.md#targets-set-beforehand).

## 10. Decisions

See [decisions](decisions/README.md).

## 11. Changes after writing

After the design was written, and before the published runs:

- **Longer timers in the tuning grid.** The first grid stopped at 60 s. That held the simple policies back: with 300 s the watchdog loses far less in the urgent-fix case. The grid now runs from 15 to 300 s for every policy with a local rule.
- **After a failure test by a second reviewer.** Seven bugs fixed: a message could replace a stored version, a reused signature was accepted, directives sent but not yet reported were missing from the capacity check, a change on top of a trial recorded the wrong way back, a dark cell caused good changes to be undone, a stalled rollout told nobody, and load figures were lost on restart. Two limits remain and are listed in section 8.
- **After a code review.** Dead nodes no longer count as capacity. State is stored before the process believes it. A wave needs at least one node that serves users. The real processes use the tuned timers too. Malformed requests are refused.

The rules in `src/evidence.ts` were not changed after the held-out situations had been seen.

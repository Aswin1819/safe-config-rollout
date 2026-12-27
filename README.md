# Safe configuration rollout

**Question.** How can configuration spread quickly, yet a harmful change that looks valid be contained and undone, even when the change broke the path you would use to undo it?

**Answer.** Mostly with simple means. Release cell by cell, roll back automatically, and let each node go back alone in two cases: when it is sick *and* cut off, or when nobody has confirmed the change within 5 minutes. In 20 simulated situations with 200 nodes this left users with 186 outage seconds in total, against 612 for a canary with automatic rollback and 3,622 for pushing to everybody.

I also built something cleverer: nodes ask *other nodes* whether the change is to blame. It reached 151 on those 20 situations, but its whole lead comes from one of them, two independent failures at once. On ten extra situations written to break it, it did far worse than the simple rule: 631 against 60. I would ship the simple rule.

*Outage seconds* are all failed user requests in the whole fleet, from the release until 700 s later, divided by the normal request rate. 10 means as much harm as the whole fleet being down for 10 s. 90 of the 186 and of the 151 come from outside faults that no policy could prevent.

![Outage seconds after an urgent fix, by length of the control plane outage](results/silence.svg)

*An urgent fix goes out during an attack, then the control plane stops. A node with a short timer throws the fix away. How long the timer is matters far more than how clever the rule is. "This design" is the comparison of nodes. Mean of 10 simulated runs per point.*

This is a personal study project, built with AI assistance. It is not meant for production use.

## How it fits together

```mermaid
flowchart LR
  A[Author] -- signed configuration --> C[Control plane]
  C -- "signed directive: trial / keep / seal" --> N1[Agent + node program]
  N1 -- report every second --> C
  LB[Load balancer view per cell] --> C
  N1 <-. "which version? well? do you hear the control plane?" .-> N2[Agents of other nodes]
```

A *cell* is a group of nodes that serves its own share of users. A change goes to two nodes, then the rest of their cell, then more cells, then everybody.

## Quick start

Needs Node 24. No other services, no build step.

```sh
npm install && npm run demo   # three situations, five policies, drawn as text
npm test                      # quick tests
npm run test:integration      # real processes on ports 4200-4299, and failure tests
```

## How it works

A node that stops hearing from the control plane after a change cannot tell which of two things happened:

| | The change cut me off | The control plane is down |
|---|---|---|
| What the node notices | silence | silence |
| What it should do | go back | keep the change |

Four rules for the node are compared:

- **none**: wait for the control plane;
- **timer**: go back when nobody has confirmed the change in time ("commit confirmed");
- **watchdog**: timer, and also go back when sick *and* cut off;
- **comparison** (this design): ask nodes with and without the change. If those without it still hear the control plane, the change is to blame. If nobody hears it, hold. If everybody has the change, nodes go back one after another, and the rest follow only if that helped.

Since nodes may go back alone, the fleet can end up in a mix of versions that nobody approved. Before a change starts, the control plane checks that the worst such mix can still carry the load. If not, it first asks nodes to give up the right to go back.

The design, its promises and its failure modes are in [docs/design.md](docs/design.md), the scored decisions in [docs/decisions](docs/decisions/README.md), and a study guide with exercises in [LEARN.md](LEARN.md). Start reading at [src/evidence.ts](src/evidence.ts), the whole local decision in one function.

## Evidence

The full tables and charts are in [results/report.html](results/report.html) (download it and open it in a browser). The raw numbers are next to it.

**Setup.** The simulator moves a clock and a simple traffic model. The agents and the control plane in it are the same code that runs in the real processes. 200 nodes in 10 cells, 10 random seeds per number, 27 December 2026, AMD Ryzen 7 250, Node 24.15. Policies with a local rule were tuned over the same timer lengths (15 to 300 s) on other seeds, and all of them chose 300 s.

### Outage seconds per situation

Mean of 10 runs. The spread between runs is below 2 except for the slow leak in the two weakest policies (up to 20).

| Situation | Push to all | Canary, automatic rollback | Cells, timer | **Cells, watchdog** | Comparison |
|---|---|---|---|---|---|
| Crashes on load | 306 | 0 | 0 | 0 | 0 |
| Empty value read as "all" | 306 | 0.1 | 0.1 | 0.1 | <0.1 |
| Slow leak, sick after 90 s | 215 | 0.2 | 0.1 | 0.1 | 0.1 |
| Harmful only when a whole cell has it | 51 | 1.0 | 0.1 | 0.1 | 0 |
| Harmful only together with earlier work | 153 | 4.3 | 0.6 | 0.6 | 0 |
| Cuts nodes off from users and control | 699 | 7.0 | 3.0 | 0.1 | <0.1 |
| Works at first, then cuts everybody off | 460 | 460 | 460 | **5.0** | 15 |
| Empty value, and the control plane dies | 613 | 3.1 | 3.1 | 0.1 | <0.1 |
| Urgent fix, then control plane down 4 min | 0.4 | 4.4 | 4.4 | 4.4 | 4.4 |
| Urgent fix accepted, then control plane down *and* another outage | 30 | 34 | 34 | 86 | **41** |
| **Sum of all 20** | **3,622** | **612** | **599** | **186** | **151** |

The ten situations not shown differ between the policies by at most 7 outage seconds, except that pushing a change that cuts nodes off from everything costs 699. Two more policies (canary with manual rollback: 847, canary with timer: 604) are in the report.

What I take from this:

- **Canary with automatic rollback already handles ordinary mistakes.** Everything after it is about rare cases.
- **The one case that separates the policies is delayed harm that cuts off everybody.** A plain timer is no help, because by then the change was accepted. Going back when sick *and* cut off is.
- **The capacity forecast and the mixture check saved less than 1 outage second each** when cells are used. The waves do the work.
- **Speed.** A good change reached all 200 nodes in 120 s, in the emergency lane in 20 s. Watching each wave for 20 s instead of 30 s lets the slow leak through (192 outage seconds instead of 0.1).

### Situations the design was not made for

Ten situations written by a separate AI reviewer with the task to find weaknesses. It wrote down which policy it expected to win before running them. Several were picked *because* the comparison should lose, so the sum is not an average case. Bugs it found were fixed. The comparison rule was not changed to do better.

| Situation | Canary, automatic rollback | Cells, watchdog | Comparison |
|---|---|---|---|
| Changed nodes wear out something everybody shares | 274 | **2.5** | 274 |
| Urgent fix that needs 93% of capacity | 4.5 | **4.4** | 280 (refused) |
| Eight nodes only, all cut off at once | 460 | **5.0** | 25 |
| Cut off 12 s, fine 30 s, repeating | 88 | **9.3** | 13 |
| Maintenance on one uplink, then on the other | 18 | 0 | 0, but the second change never starts |
| The other five | 39 | 39 | 39 |
| **Sum of all 10** | **883** | **60** | **631** |

### Real processes against the simulator

The same code in real processes, with real HTTP, Ed25519 signatures and files: 40 nodes in 5 cells, sharing two host processes, plus one control plane process. Time runs ten times faster. Seven situations, the three policies with cells, three seeds each, compared with the simulator at the same size.

- All 63 runs ended the same way (accepted, undone, refused or waiting for a person), and the policies came out in the same order.
- The largest difference in a single run was 1.5 outage seconds.
- Five more runs were rejected and repeated, because a host process was aborted by Windows (code 3221226505). The laptop was short of memory at the time, but I have not proven that this is the cause.

| Situation (3 real runs each) | Cells, timer: real / simulated | Cells, watchdog | Comparison |
|---|---|---|---|
| Works at first, then cuts everybody off (stopped after 290 s) | 50 / 51 | 5.2 / 5.0 | 22 / 22 |
| Urgent fix accepted, then double outage (stopped after 490 s) | 33 / 34 | 84 / 85 | 42 / 43 |

### Promises under random faults

1,500 random histories with 20,018 changes, 14,937 process restarts and 30,539 local undos, checked after every simulated second: no broken promise. To check the tests themselves, the code was broken on purpose in 25 places. The quick tests and failure tests noticed all 25 ([list](results/mutation.txt)).

### Targets set beforehand

| | Target | Comparison (the design they were set for) | Cells, watchdog |
|---|---|---|---|
| T1 | Harm stays within one cell, if it shows before the rollout ends | met | met |
| T2 | Users served again within 60 s when the change breaks the path | met, worst median 19 s | met, 9 s |
| T3 | Good change everywhere within 180 s, emergency 30 s | met, 120 s and 20 s | met, same |
| T4 | Control plane away 4 min in the last wave: at most a quarter of nodes undo a good change | met, none. At 400 s: 155 of 200 | met, none. At 400 s: 180 of 200 |
| T5 | No split versions after 1,000 random histories | met, 1,500 | not run for this policy at that length |
| T6 | No more outage than the strongest simple policy | met on the 20 situations (151 against 186), **missed on the held-out ten** (631 against 60) | |
| T7 | Real processes agree with the simulator on the outcome and the order of policies | met, 21 of 21 runs | met, 21 of 21 |

### Run it again

```sh
npm run simulated             # every simulated number, about 15 minutes on this laptop
npm run real -- --no-fsync    # real processes, about 25 minutes
npm run mutation && npm run report
```

## Limits

- **The situations are mine.** The sums depend on which situations are in the list and how strong each is. Read the rows, not only the sums.
- **The traffic is a model.** Cells of equal size, constant load at 40% of capacity, even load balancing. It says nothing about real network behaviour.
- **Real processes share machines here.** 40 nodes live in two host processes on one laptop, without flushing files to disk in the measured runs.
- **People are an assumption:** 5 minutes to notice and undo by hand.
- **Not solved by any policy here:** harm that appears after the half hour in which nodes may go back alone, and changes that destroy data.
- **Mistaken for an ordinary outage:** a change that overloads the control plane for everybody. Nodes hold for the full 5 minutes, where a 15 s timer would heal it in 15 s.
- **Two known gaps**, each with a test marked `todo`: repeating the latest signed answer to a node keeps its trial alive, and after a control plane restart a cell that has not reported yet blocks new changes for everybody, urgent ones too.
- **No authentication between processes.** Configuration and directives are signed, reports are not. Everything listens on 127.0.0.1 only.

## Prior work

None of the parts are new.

- **Undo unless confirmed:** NETCONF confirmed commit ([RFC 6241](https://www.rfc-editor.org/rfc/rfc6241.txt)), Junos, [deploy-rs](https://github.com/serokell/deploy-rs), and [Cisco Meraki](https://documentation.meraki.com/Platform_Management/Dashboard_Administration/Troubleshooting_and_Support/Troubleshooting/Behavior_during_Connection_Loss_to_Cisco_Meraki_Cloud) for cloud-managed fleets.
- **Waves, health checks, automatic rollback:** [AWS AppConfig](https://docs.aws.amazon.com/appconfig/latest/userguide/appconfig-creating-deployment-strategy.html), [Facebook Configerator](https://sigops.org/s/conferences/sosp/2015/current/2015-Monterey/printable/008-tang.pdf), [Microsoft Gandalf](https://web.eecs.umich.edu/~ryanph/paper/gandalf-nsdi20.pdf).
- **Checking the combined state of a fleet:** [Statesman](https://www.cs.princeton.edu/~jrex/papers/statesman14.pdf).
- **Choosing per setting what to do with an unusable value:** [Cloudflare](https://blog.cloudflare.com/code-orange-fail-small-complete/).
- **Most of these in one tool:** [NixFleet](https://github.com/arcanesys/nixfleet), judged from its documentation; we did not run it.

In about twenty searches we did not find a measurement of wrong undos against missed undos for different local rules, or a fleet-wide safety check applied to the undos themselves. Those two are what this project adds.

## Licence

[MIT](LICENSE)

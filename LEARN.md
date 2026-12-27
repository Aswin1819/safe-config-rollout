# Study guide

Read this next to the code. It starts from nothing and ends with the questions an interviewer would ask.

1. [The problem](#1-the-problem-from-first-principles)
2. [The code, in reading order](#2-the-code-in-reading-order)
3. [The decisions](#3-the-decisions)
4. [Bugs found on the way](#4-bugs-found-on-the-way)
5. [Exercises](#5-exercises)
6. [Interview questions](#6-interview-questions)
7. [Two-minute explanation](#7-two-minute-explanation)
8. [Resume bullets](#8-resume-bullets)
9. [Exercise answers](#9-exercise-answers)

## 1. The problem, from first principles

**Configuration is code that skips the queue.** A program change is built, tested and released slowly. A configuration change is a few numbers or words, and it reaches every machine in seconds. That speed is wanted: it blocks an attack or turns off a broken feature. It also carries a mistake everywhere in seconds.

**"Valid" only means well-formed.** `blockPrefix: ""` is a perfectly good text value. It also matches every address, so the node refuses everybody. No format check can know that was not intended.

**So release in steps.** Give the change to a few nodes (a *canary*), compare them with the rest, go on if they are well. This catches harm that shows quickly on the nodes that have it. It misses:

- harm that appears **later**, after everybody has the change;
- harm that needs **many** nodes, such as a cell that runs out of capacity only when all its nodes got slower;
- harm that lands on **other** nodes: a node taken out of service looks perfectly healthy, and its neighbours drown.

**Undoing needs a way in.** To undo, the control plane sends another change. If the first change closed the firewall towards the control plane, that message never arrives. The node will keep the bad change for ever, unless it can act alone.

**The dead-man timer.** Network engineers have done this for decades: "apply this, and go back in ten minutes unless I confirm". If I locked myself out, I cannot confirm, so it heals.

**The hidden weakness.** The node goes back whenever it hears nothing. But silence has two causes:

| | The change cut me off | The control plane is down |
|---|---|---|
| What I notice | silence | silence |
| Right action | go back | stay |

The timer always answers "go back". During an incident, when the control plane is most likely to be in trouble, it throws away the fix.

**The idea tested here: ask someone who is in the other situation.** A node with the change asks nodes without it: do *you* hear the control plane? This is the canary comparison again, only made by the nodes themselves.

**And when everybody has the change?** Then nobody can be compared with. So the nodes *make* a comparison: each waits a different time, and the first few go back alone. If they get better, the rest follow. If not, the change was not the cause and the rest stay. A few nodes pay so that all can know.

**Undos are changes too.** If nodes can go back by themselves, the fleet can be in any mix of versions, and nobody approved those mixes. Suppose version 1 has uplink *a* out of service, version 2 has both in service, version 3 has *b* out. Every version is safe. A cell where some nodes run 3 and others went back to 1 has no uplink at all. The control plane must count the *right to go back* as part of the state.

## 2. The code, in reading order

About 1,000 lines matter. Start with the decision, then what surrounds it.

1. [`src/evidence.ts`](src/evidence.ts): **the heart.** One pure function, `decide`. Read it until you can draw its branches from memory.
2. [`src/config.ts`](src/config.ts): what a setting is, what "valid" checks, the two signatures, fallback values.
3. [`src/agent.ts`](src/agent.ts): the node's state machine. Look at `change()`: save first, apply second. Look at the constructor: it is also the crash recovery.
4. [`src/fleet.ts`](src/fleet.ts): the worst mix of versions, in a few lines. Ask yourself why it does not need to try every mix.
5. [`src/controller.ts`](src/controller.ts): `tick()` is the rollout loop, `trouble()` decides whether the change is to blame, `proven()` decides whether a wave may pass, `admit()` decides whether it may start.
6. [`src/policy.ts`](src/policy.ts): the seven policies as switches on the same code.
7. [`src/app.ts`](src/app.ts) and [`src/scenarios.ts`](src/scenarios.ts): how settings cause harm, and the situations.
8. [`src/sim.ts`](src/sim.ts): one simulated second in `step()`. The agent and controller do not know that time is simulated.
9. [`src/chaos.ts`](src/chaos.ts): random histories and the promises checked each second.
10. [`src/journal.ts`](src/journal.ts) and [`src/real/`](src/real): the same classes with real files, sockets, signatures and processes.

## 3. The decisions

Each has a [scored record](docs/decisions/README.md). In one paragraph each:

- **Simulate the clock, not the logic.** Agent and controller receive time, network and disk from outside. The same class runs in a simulated fleet and in a real process. The alternative, a separate model, would test a copy.
- **Compare instead of a plain timer.** The timer is simpler and stays in the comparison. The measurements show where each wins.
- **Count undo rights.** Waiting for them to expire is simpler but blocks the next change for half an hour. Giving them up on request ("seal") takes seconds when nodes answer.
- **One file per process.** Write a new file, flush, rename, with a checksum. A replicated store would answer a question this project does not ask.
- **Strong opponents.** Improvements found while building went into every policy, and every policy with a local rule was tuned over the same timer lengths. Where a step of the ladder adds several things at once, an ablation takes them apart.

## 4. Bugs found on the way

These taught more than the parts that worked at once. The first eight were found by running, most of them by the random histories. The last four were found by reviewers who tried to break it.

1. **Silence passed as success.** A wave was accepted because no bad report arrived. No report could arrive: the change had cut the nodes off while others were silent for another reason. Now a wave needs *good* reports.
2. **Old news as evidence.** A sick node asked others, and they had been well, ten seconds earlier, before the outage hit everybody. Only answers from after the trouble began count now.
3. **An idle node counted as healthy.** A drained node serves nobody, so it has no failures. It "proved" that a harmful change was fine.
4. **A fix blamed for the fire.** During an attack all nodes are sick. The fix arrived, and one second later the node was still sick, so the rollout was stopped. Each node now gets time to show the effect.
5. **Pressing on during an outage.** When changed and unchanged nodes are equally sick, the change is not to blame, but releasing further is still unwise. The rollout now pauses.
6. **A restart gave a trial extra time.** The timer lived in memory. A node that restarted got a new one.
7. **"Absent" for ever.** Nodes unreachable at the start were left out of the judgement, also after they came back and took the change.
8. **No measurement read as zero.** A control plane that had just restarted knew no load, took the demand as zero and approved an unsafe change. This appeared once in 1,500 random histories.
9. **Dead nodes counted as capacity.** The check before a change took a node's last report as proof that it still works. A cell with many dead nodes could be drained.
10. **Memory ahead of disk.** The process updated its own state first and stored it second. Had storing failed, it would have acted on a decision that a restart would forget.
11. **A reused signature.** To save work, a node skipped the check for a signature it had seen, without looking at whether it covered the same text.
12. **Tuned here, not there.** The real processes ran with default timers and the simulator with tuned ones, so comparing them said little.

The common thread: *missing information was treated as good information*. Numbers 1, 3, 7, 8 and 9 are the same mistake.

## 5. Exercises

Predict first, then run. Answers are in [section 9](#9-exercise-answers).

1. **Lock yourself out.** Run `npm run demo`. Before looking at the first block, write down what "canary, automatic rollback" does with two nodes that cannot be reached. What limits the harm?
2. **Remove the safety of evidence.** In `src/evidence.ts` make `since` return all answers whatever their age. Run `npm test`. Which test fails, and what would happen in a real outage?
3. **Everyone at once.** In `results/tuned.json` set `chosen.full.turns` to 1 and run `node experiments/sims.ts silence`. Which two numbers in the row "this design" move, and in which directions?
4. **Break the mixture check.** In `src/fleet.ts` change `every` to `some`. Which tests notice? Construct by hand the smallest cell that ends without an uplink.
5. **A new way to harm.** Add a setting whose bad value makes a node answer correctly but slowly. Which policy notices? What must a node report?
6. **Fool the comparison.** Find a harmful change for which "nobody hears the control plane" is true *because of* the change. What does each rule do? (One is in `src/scenarios.ts`.)
7. **Longer memory.** Set `probation` to 60 seconds. Which situation goes back to being a disaster, and why is there no perfect value?

## 6. Interview questions

**1. What does this project show, in one sentence?**
When a node loses the control plane after a change, silence alone cannot tell it whether to go back; asking nodes in the other situation can, and I measured what each rule costs when it is wrong.

**2. Isn't this just commit-confirm?**
It starts there, and I say so. Commit-confirm answers every silence with "undo". That is right when the change cut the node off and wrong when the control plane is down. I kept it as a baseline and measured both kinds of error.

**3. Why not just make the control plane highly available?**
Do that too. It makes one of the two causes rarer, not impossible, and it does nothing for the other: a perfect control plane cannot reach a node whose firewall was closed by the change.

**4. Which part would you ship first?**
Cell-by-cell waves with automatic rollback, then a timer on each node, then the simple rule "go back if sick *and* cut off". That is also where I would stop. With a five-minute timer it left 186 outage seconds over my 20 situations, my full design 151, and on ten situations written to break them the simple one won 60 to 631.

**5. Where does your design lose?**
In more places than it wins. When a change breaks everybody after acceptance, nodes go back in turns: 15 outage seconds instead of 5. When the first nodes to go back do not get better, because the change has worn out something shared, the rest conclude that the change is innocent: 274 instead of 2.5. The capacity forecast refuses a fix that would just have fitted. It wins one case clearly: a good fix is in place, the control plane is down, and an unrelated outage makes everybody sick. There the simple rule throws the fix away: 86 against 41.

**6. Why should I trust a simulator you wrote yourself?**
For the logic, because it is the shipped code, not a copy. For the traffic, less: it is a simple model. That is why I ran a smaller fleet as real processes and compared the outcomes side by side. It still says nothing about real network behaviour at scale.

**7. You designed the scenarios. Didn't you design them to win?**
That risk is real. So the baselines got the same fixes, tuning used other seeds, and a second set of situations was written by a reviewer who had not designed the rules, with predictions written down before running. The README reports those as well.

**8. A peer lies. What happens?**
Quite a lot. A lie can cause an unneeded undo to a version that was accepted before. It can also prevent a needed one: a node on trial that believes nodes without the change are sick holds past the limit, and a sick node in probation that hears "I went back and am still sick" stays. It cannot make a node run anything unsigned. Lying nodes were out of scope; authenticated peer answers and asking more peers would be the next step.

**9. Why two signatures?**
The author's key signs content and can stay offline. The control plane's key signs who runs what and has to be online. Stealing the online key lets an attacker choose among configurations that were once approved, not write new ones. That includes old ones, so I would add an expiry date to the author's signature.

**10. How do you stop an old directive from being replayed?**
Every directive has a number and the node keeps the highest it has seen. The control plane reserves numbers in blocks *before* using them, so after a crash it continues above anything it may have sent. One gap remains: repeating the *latest* directive is accepted, because an unchanged answer is sent again every second. Somebody who can answer in the control plane's place can so keep a trial alive. An authenticated connection or a signed time would close it.

**11. The agent crashes between saving and applying. Then?**
Saved but not applied: on restart it applies the new version, still as a trial, with the old one stored. Nothing is applied that was not saved. A second restart in the same trial is blamed on the change.

**12. Checking every mix of versions is exponential. How do you do it?**
Capacity adds up over nodes, and one node's version does not change another's capacity. So the worst mix is the sum of each node's worst case. A test compares it with trying every mix. It would not hold for effects that interact, such as two versions that cannot talk to each other.

**13. What if the capacity model is wrong?**
Then the check passes wrongly, and the running rollout has to catch it: the failures of users in a changed cell, and the measured cost per request on the first nodes. That is why there are three checks. My ablation says that with cell-by-cell waves the extra two saved very little; the waves did the work.

**14. How do you pick the length of the timer?**
A long timer keeps good changes through longer outages of the control plane; a short one frees cut-off nodes sooner. With waves only two nodes are cut off in the first step, so a long timer costs little: 3 outage seconds at 300 s against 0.3 at 30 s. A short timer throws away an urgent fix: 83 against 4.4 when the control plane is away for four minutes. My first tuning grid stopped at 60 s and made the simple policies look much worse than they are.

**15. Why does the emergency lane still have a first cell?**
Because emergencies are when mistakes happen. The lane shortens the watching time. It does not skip the first cell.

**16. Harm appears after two days. What does this do?**
Nothing. The local undo right lasts half an hour. Longer rights mean older versions coming back, and those get less safe with age. Late harm needs monitoring, people, and several old versions kept.

**17. Why not let nodes vote?**
A vote needs a quorum, and the case we care about is a broken network. Each node here decides with whoever answers. The cost is that two nodes can decide differently for a while. The control plane repairs that afterwards, and a test checks that it does.

**18. How would this work with 100,000 nodes?**
The local decision does not change: four questions per second per node in trouble. The control plane needs sharding by cell and a summary per cell instead of every report. The final wave should be split, because with 100,000 nodes "everybody else" is too large a step.

**19. What is the weakest number in your README?**
The outage seconds of the urgent fix. They depend on how strong I made the attack and how long the control plane was away. The direction would hold; the size is a property of my scenario.

**20. What did you get wrong at first?**
Two things. I expected the comparison to win, and with short timers it seemed to. Once the simple rule was allowed a longer timer, nearly all of that lead was gone. And I treated missing information as good information, five separate times. See [section 4](#4-bugs-found-on-the-way).

## 7. Two-minute explanation

> Configuration spreads faster than code, and with fewer checks. Everybody knows to release it step by step. I was interested in the next problem: what if the change breaks the path you would use to undo it?
>
> The classic answer is a timer on each machine. If nobody confirms, it goes back. That works, but it treats every silence the same. And silence has two causes. Either the change cut me off, and I should go back. Or the control plane is down, and going back throws away a good change, maybe the fix for the very incident we are in.
>
> So I built a control plane and agents, and compared seven policies on twenty situations. The agents in my design ask machines that do *not* have the change whether they still hear the control plane. If they do, the change is to blame. If everyone already has the change, a few machines go back first, and the others follow only if that helped.
>
> And then the simple rule won. For ordinary bad changes, a canary with automatic rollback was just as good. For the hard ones, "go back if you are sick and cut off", plus a five-minute timer, did nearly everything: 186 outage seconds over all situations against 151 for my design, and all of that difference came from one double failure. On ten situations written to break it, my design lost by a factor of ten. So I would ship the simple rule, and I can show exactly which case it gives up.
>
> The other lesson was about capacity: if machines may go back alone, the fleet can end up in mixes nobody approved, so the right to undo has to be counted before the next change.
>
> I tested it with random failure histories, and the bugs those found were almost all one mistake: treating missing information as good news.

## 8. Resume bullets

- Built a configuration rollout system in TypeScript in which nodes can undo a harmful change alone after losing the control plane. Compared 7 policies on 20 failure situations: 186 outage seconds with the recommended policy against 612 with a canary and automatic rollback, and 3,622 with a direct push (simulated, 200 nodes).
- Showed with 10 held-out situations that a simple rule (go back if sick and cut off) beats the more complex design I had built, 60 against 631 outage seconds, and recommended the simple one.
- Checked 8 safety promises over 1,500 random fault histories with 14,937 process restarts, and proved the tests by breaking the code on purpose in 25 places.

## 9. Exercise answers

1. The control plane notices at once and stops, so the harm stays at two nodes. But its rollback cannot reach those two. They stay broken until the end. Small waves limit the harm; they do not repair it.
2. `compare: answers older than the trouble do not count` fails. In a real outage that hits everybody, each node would remember that others were well a moment ago, conclude that its change is to blame, and undo it. A dependency failure would turn into a mass undo.
3. The certificate case (`expiry`) gets faster, from 15 to 5 outage seconds, because nobody waits for a turn. The fix with a double outage (`fix-both`) gets worse, from 41 to 86, because all 200 nodes go back instead of about 26. Those are the numbers of the simple watchdog: without turns, the two rules are nearly the same. The fix with a 400 s outage moves a little too.
4. The comparison with every mix, and the random histories, which count capacity with their own code. Two nodes: one on uplink *a*, one on *b*. The *a* node goes back to the version that drains *a* while the *b* node runs the version that drains *b*.
5. None, unless a node reports response times and counts slow answers as failures. The load balancer's view must count them too. A policy sees only what is measured.
6. `kills-control`: changed nodes overload the control plane, so nobody hears it. The timer goes back after its lease and heals the control plane. The comparison sees that unchanged nodes hear nothing either, calls it an outage and holds until the limit.
7. The certificate that expires four minutes after release. With a short undo right it has ended by then. With a very long one, nodes may go back to a version so old that it no longer works. The right length depends on how long an old version stays usable.

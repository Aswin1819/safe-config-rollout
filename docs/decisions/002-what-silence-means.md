# 002: What a node does when it hears nothing

**Context.** A node on trial loses the control plane. The change may be the cause, or not.

| Option | For | Against | Core x3 | Learn x3 | Correct x3 | Orig x2 | Simple x2 | Machine x2 | Total |
|---|---|---|---|---|---|---|---|---|---|
| A. Always go back after a timer | Simple, proven in network devices | Throws away good changes whenever the control plane stops | 3 | 3 | 3 | 1 | 5 | 5 | 49 |
| B. Stay unless also sick | Simple, keeps good changes | A node that is cut off but well is lost for good | 3 | 3 | 2 | 2 | 5 | 5 | 48 |
| C. Ask nodes with and without the change; take turns when nobody is left to compare | Uses the information that exists | More messages, more rules, fooled when a change hurts everybody's path | 4 | 5 | 4 | 4 | 2 | 5 | 61 |
| D. Vote among peers before going back | Coordinated | Needs a quorum exactly when the network is broken | 3 | 4 | 3 | 3 | 1 | 4 | 46 |

**Decision: C**, with A and B kept as measured alternatives. The score favours C partly for learning value; whether it is worth its complexity is a question for the results, not the score.

**After measuring.** It was not. A long timer plus "go back when sick and cut off" (a mix of A and B that the table does not list) came close on the published situations, 186 against 151 outage seconds, and won the held-out ones, 60 against 631. The comparison stays in the code as the thing that was tested, not as the recommendation.

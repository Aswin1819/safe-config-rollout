#!/bin/sh
# Every simulated result, in order.
set -e
for step in ${*:-tune compare silence speed ablation fallback scale chaos}; do echo "== $step"; node experiments/sims.ts "$step"; done

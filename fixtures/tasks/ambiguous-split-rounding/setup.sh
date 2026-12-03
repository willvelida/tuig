#!/bin/sh
set -eu
workspace=${1:?Pass a fresh ledger-lite fixture workspace}
test -f "$workspace/.ledger-lite-fixture-v1"
test -f "$workspace/ledger_lite/__init__.py"
task_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
mkdir -p "$workspace/tests-visible"
cp "$task_dir/tests-visible/test_feature.py" "$workspace/tests-visible/test_feature.py"
# The contract seed only; the behavioural oracle, answer, hidden tests and solutions stay out.
mkdir -p "$workspace/.tuig/contract"
for name in brief.md requirements.yaml acceptance.json assumptions.yaml open-questions.yaml; do
  cp "$task_dir/contract-seed/$name" "$workspace/.tuig/contract/$name"
done
cp "$task_dir/contract-seed/progress-log.txt" "$workspace/.tuig/contract/progress.log"

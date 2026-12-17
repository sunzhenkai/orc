#!/usr/bin/env bash
set -euo pipefail

# End-to-end heterogeneous multi-agent workflow example for orc.
# Demonstrates:
#   1. Discovering local mature ACP agents via harnix
#   2. Switching domain (work) and creating a concrete problem task
#   3. Generating a validated 4-section structured plan via a mature agent
#   4. Approving the plan and splitting it into DAG subtasks
#   5. Assigning DIFFERENT agents + models to S1 and S2
#   6. Running the DAG with handoff and verifying generated artifacts
#
# Override agents/models via environment variables:
#   ORC_PLANNER_AGENT="acp:opencode"
#   ORC_SUBTASK1_AGENT="acp:opencode"
#   ORC_SUBTASK2_AGENT="acp:kimi"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ORC_BIN="${REPO_ROOT}/dist/cli/bin.js"

if [[ ! -f "${ORC_BIN}" ]]; then
  echo "Building orc first..."
  (cd "${REPO_ROOT}" && pnpm build)
fi

WORK_ROOT="${ORC_EXAMPLE_DIR:-$(mktemp -d -t orc-e2e-XXXXXX)}"
export ORC_HOME="${WORK_ROOT}/.orc-home"
PROJECT_DIR="${WORK_ROOT}/demo-project"
mkdir -p "${PROJECT_DIR}"

PLANNER_AGENT="${ORC_PLANNER_AGENT:-acp:opencode}"
SUBTASK1_AGENT="${ORC_SUBTASK1_AGENT:-acp:opencode}"
SUBTASK2_AGENT="${ORC_SUBTASK2_AGENT:-acp:kimi}"

echo "==> Workspace: ${WORK_ROOT}"
echo "==> Planner:   ${PLANNER_AGENT}"
echo "==> S1 Agent:  ${SUBTASK1_AGENT}"
echo "==> S2 Agent:  ${SUBTASK2_AGENT}"

echo ""
echo "[1/6] Discovering and syncing local mature ACP agents..."
node "${ORC_BIN}" agent discover --sync
node "${ORC_BIN}" agent use acp --readonly-only false

echo ""
echo "[2/6] Switching to 'work' domain and creating task..."
node "${ORC_BIN}" domain use work
TASK_JSON="$(node "${ORC_BIN}" task new "Build tiny word-count ESM helper" \
  --cwd "${PROJECT_DIR}" \
  --agent "${PLANNER_AGENT}" \
  --problem "In ${PROJECT_DIR}, create a zero-dependency Node.js ESM module wordcount.mjs exporting countWords(text) that returns { words, lines, chars }, plus a Node built-in test file wordcount.test.mjs that verifies empty strings, multiline text, and extra whitespace using node --test." \
  --json)"
TASK_CODE="$(node -e "console.log(JSON.parse(process.argv[1]).code)" "${TASK_JSON}")"
echo "Created task: ${TASK_CODE}"

echo ""
echo "[3/6] Generating 4-section structured plan via ${PLANNER_AGENT}..."
node "${ORC_BIN}" task plan "${TASK_CODE}" --agent "${PLANNER_AGENT}" --permission readonly

echo ""
echo "[4/6] Approving plan and defining 2 dependent subtasks..."
node "${ORC_BIN}" task approve "${TASK_CODE}"

node "${ORC_BIN}" subtask add "${TASK_CODE}" S1 "Implement wordcount.mjs" \
  --objective "Create wordcount.mjs in ${PROJECT_DIR} exporting countWords(text) -> { words, lines, chars }. Keep it pure zero-dependency ESM. Do not create tests yet." \
  --acceptance "wordcount.mjs exists and exports countWords(text)" \
  --agent "${SUBTASK1_AGENT}" \
  --permission auto

node "${ORC_BIN}" subtask add "${TASK_CODE}" S2 "Add tests and verify with node --test" \
  --depends S1 \
  --objective "Read wordcount.mjs created by S1 in ${PROJECT_DIR}, create wordcount.test.mjs using node:test and node:assert/strict covering empty input, whitespace normalization, and multiline text, then run 'node --test wordcount.test.mjs' and verify all tests pass." \
  --acceptance "node --test wordcount.test.mjs exits 0 with all assertions passing" \
  --agent "${SUBTASK2_AGENT}" \
  --permission auto

echo ""
echo "[5/6] Subtask plan with heterogeneous Agent + Model bindings:"
node "${ORC_BIN}" subtask list "${TASK_CODE}"

echo ""
echo "[6/6] Running DAG orchestration..."
node "${ORC_BIN}" task run "${TASK_CODE}" --permission auto

echo ""
echo "==> Final task overview:"
node "${ORC_BIN}" task show "${TASK_CODE}"

echo ""
echo "==> Independent verification of generated files in ${PROJECT_DIR}:"
ls -la "${PROJECT_DIR}"
node --test "${PROJECT_DIR}/wordcount.test.mjs"
echo "E2E example succeeded!"

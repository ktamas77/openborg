#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${OPENBORG_TEST_RUNNER:-}" == github-hosted && -n "${RUNNER_TEMP:-}" ]] || exit 2

root=$(pwd)
prior="$RUNNER_TEMP/openborg-prior"
snapshot="$RUNNER_TEMP/openborg-before-upgrade"
state="$RUNNER_TEMP/openborg-upgrade-state.json"
baseline=6f9dcafde64d2a51160580707ccf1a40b3412374
mkdir "$prior"
git fetch --no-tags --depth 1 origin "$baseline"
git archive "$baseline" | tar -x -C "$prior"

# shellcheck source=infrastructure/deployment/local-env.sh
. infrastructure/deployment/local-env.sh
compose_args=(-f docker-compose.yml -f tests/compose.yml)

# The pinned release predates the migration lock. Start its schema changes through one service first.
start_prior() {
  docker compose "${compose_args[@]}" up --build -d --wait api
  docker compose "${compose_args[@]}" up -d --wait dispatcher
}
(
  cd "$prior"
  initialize_local_env
  start_prior
  node --env-file=.env "$root/tests/release-drill.mjs" seed "$state"
  docker compose stop api dispatcher runtime
  bin/openborg backup "$snapshot"
)
install -m 0600 "$prior/.env" .env
docker compose "${compose_args[@]}" up --build -d --wait
node --env-file=.env tests/release-drill.mjs verify "$state"
# Both processes start together and share one applied migration on the upgraded database.
test "$(docker compose exec -T db psql -U openborg -Atqc 'SELECT count(*) FROM schema_migrations')" = 1

# Provider metadata is reconciled even when the schema version is already applied.
docker compose stop api dispatcher
docker compose exec -T db psql -v ON_ERROR_STOP=1 -U openborg -qc "DELETE FROM provider_model_catalogs WHERE provider='openrouter'"
docker compose "${compose_args[@]}" up -d --wait api dispatcher
test "$(docker compose exec -T db psql -U openborg -Atqc "SELECT provider FROM provider_model_catalogs WHERE provider='openrouter'")" = openrouter

# Rollback is destructive only inside this disposable runner. Use the pre-upgrade data on the old code.
docker compose stop api dispatcher runtime
agent=$(node -p 'require(process.argv[1]).agent' "$state")
docker rm "openborg-agent-$agent"
docker volume rm "openborg-home-$agent" "openborg-workspace-$agent"
docker compose "${compose_args[@]}" down -v
cd "$prior"
docker compose up -d --wait db
bin/openborg restore "$snapshot"
start_prior
node --env-file=.env "$root/tests/release-drill.mjs" verify "$state"

#!/usr/bin/env bash
set -euo pipefail

# This test rebuilds the disposable deployment on a GitHub-hosted runner.
[[ "${GITHUB_ACTIONS:-}" == true && "${OPENBORG_TEST_RUNNER:-}" == github-hosted && -n "${RUNNER_TEMP:-}" ]] || exit 2
profile=$(docker compose exec -T db psql -U openborg -d openborg -tAc "
  SELECT r.agent_id::text || '|' || r.output FROM runs r JOIN agents a ON a.id=r.agent_id
  WHERE r.status='completed' AND r.output LIKE 'Browser profile %'
  ORDER BY a.created_at, r.created_at DESC LIMIT 1
")
IFS='|' read -r restored_agent restored_profile <<< "$profile"
umask 077
export RESTIC_REPOSITORY="$RUNNER_TEMP/openborg-restic"
export RESTIC_PASSWORD_FILE="$RUNNER_TEMP/openborg-restic-password"
openssl rand -hex 32 > "$RESTIC_PASSWORD_FILE"
restic init
bin/openborg backup-offsite "$restored_agent"
agent_snapshot=$(restic snapshots --json --tag "openborg-agent-$restored_agent" | jq -er '.[0].id')
docker compose stop api dispatcher runtime
before=$(docker compose exec -T db psql -U openborg -d openborg -tAc 'SELECT count(*) FROM runs')
bin/openborg backup-offsite
install_snapshot=$(restic snapshots --json --tag openborg-installation | jq -er '.[0].id')
restic check --read-data
reset_deployment() {
  docker ps -aq --filter label=org.openborg.agent | xargs -r docker rm
  docker volume ls --format '{{.Name}}' | awk '/^openborg-(home|workspace)-[0-9a-f-]{36}$/' | xargs -r docker volume rm
  docker compose -f docker-compose.yml -f tests/compose.yml down -v
  docker compose up -d --wait db
}
reset_deployment
bin/openborg restore-offsite "$agent_snapshot" "$restored_agent"
[[ "$(docker compose exec -T db psql -U openborg -d openborg -tAc 'SELECT count(*) FROM agents WHERE work_paused')" == 1 ]]
[[ "$(docker compose exec -T db psql -U openborg -d openborg -tAc 'SELECT count(*) FROM vault_credentials')" == 0 ]]
[[ "$(docker compose exec -T db psql -U openborg -d openborg -tAc 'SELECT count(*) FROM agents')" == 1 ]]
docker compose exec -T db psql -U openborg -d openborg -tAc 'SELECT output FROM runs' | grep -Fx "$restored_profile"
database_image=$(docker compose images -q db)
docker run --rm --network none --read-only --entrypoint cat \
  --mount "type=volume,src=openborg-workspace-$restored_agent,dst=/volume,readonly" "$database_image" /volume/report.txt |
  grep -q 'OpenBorg Fixture'
reset_deployment
bin/openborg restore-offsite "$install_snapshot"
after=$(docker compose exec -T db psql -U openborg -d openborg -tAc 'SELECT count(*) FROM runs')
[[ "$before" == "$after" && "$after" -gt 0 ]]
docker compose -f docker-compose.yml -f tests/compose.yml up -d --wait api dispatcher
node --env-file=.env tests/restored-install.mjs "$restored_agent" "$restored_profile"

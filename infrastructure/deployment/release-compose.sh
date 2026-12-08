#!/usr/bin/env bash
# Prints the standalone compose.yaml a release publishes: docker-compose.yml running the images of one version.
set -euo pipefail
[[ $# == 1 && "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || { echo 'Usage: release-compose.sh VERSION' >&2; exit 1; }
cd "$(dirname "$0")/../.."
printf '# OpenBorg %s from the published images. Start it with: docker compose up -d\n' "$1"
printf '# Settings and secrets come from .env in this folder. https://github.com/ktamas77/openborg/blob/v%s/docs/DEPLOYMENT.md\n' "$1"
# docker compose config writes each volume and network under a fixed name. Left in, a second installation
# under another project name would attach to the first one's database. Drop them so names follow the project.
docker compose -f docker-compose.yml -f infrastructure/deployment/compose.images.yml config --no-interpolate |
  grep -v '^    name: ' | sed "s/\${OPENBORG_VERSION}/$1/g"

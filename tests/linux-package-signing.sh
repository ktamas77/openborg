#!/usr/bin/env bash
set -euo pipefail

[[ $# == 1 && -f "$1" && "$1" == *.deb ]] || {
  printf '%s\n' 'Pass the generated Debian installer.' >&2
  exit 2
}
signer=$(cd "$(dirname "${BASH_SOURCE[0]}")/../apps/desktop" && pwd)/sign-linux.sh
temp=$(mktemp -d)
cleanup() {
  gpgconf --homedir "$temp/key" --kill gpg-agent || true
  rm -rf -- "$temp"
}
trap cleanup EXIT
umask 077
mkdir "$temp/key" "$temp/verify" "$temp/dist"
cp "$1" "$temp/dist/OpenBorg-fixture.deb"
passphrase=$(openssl rand -hex 32)
identity='OpenBorg release fixture <signing-fixture@example.invalid>'
printf '%s\n' "$passphrase" | gpg --homedir "$temp/key" --batch --pinentry-mode loopback \
  --passphrase-fd 0 --quick-generate-key "$identity" ed25519 sign 1d
fingerprint=$(gpg --homedir "$temp/key" --with-colons --list-keys "$identity" | awk -F: '$1 == "fpr" {print $10}')
export OPENBORG_LINUX_SIGNING_KEY OPENBORG_LINUX_FINGERPRINT="$fingerprint" OPENBORG_LINUX_SIGNING_PASSPHRASE="$passphrase"
OPENBORG_LINUX_SIGNING_KEY=$(printf '%s\n' "$passphrase" | gpg --homedir "$temp/key" --batch --pinentry-mode loopback \
  --passphrase-fd 0 --export-secret-keys "$fingerprint" | base64 | tr -d '\n')

cd "$temp"
bash "$signer"
gpg --homedir "$temp/verify" --batch --import dist/OpenBorg-Linux-key.asc
trusted=$(gpg --homedir "$temp/verify" --with-colons --list-keys | awk -F: '$1 == "fpr" {print $10}')
test "$trusted" = "$fingerprint"
gpg --homedir "$temp/verify" --batch --verify dist/OpenBorg-fixture.deb.asc dist/OpenBorg-fixture.deb
printf x >>dist/OpenBorg-fixture.deb
if gpg --homedir "$temp/verify" --batch --verify dist/OpenBorg-fixture.deb.asc dist/OpenBorg-fixture.deb >/dev/null 2>&1; then
  printf '%s\n' 'A modified Debian installer unexpectedly passed signature verification.' >&2
  exit 1
fi
printf '%s\n' 'Verified the generated Debian package and rejected a modified copy.'

#!/usr/bin/env bash
# Keeps the Ubuntu packages a CI job installs, with the signed index they came from,
# so a later run on the same runner image installs them without contacting a mirror.
set -euo pipefail
[[ $# -ge 2 ]] || { echo 'Usage: system-packages.sh restore|online|save DIRECTORY [exact]' >&2; exit 1; }
store=$(realpath -m "$2")
index=/var/local/ubuntu-index
sources=/etc/apt/sources.list.d
online=/etc/apt/sources.online

case $1 in
  restore)
    mkdir -p "$store"
    sudo find "$store" -maxdepth 1 -name '*.deb' -exec cp -t /var/cache/apt/archives {} +
    # A set saved for another image or package list only spares apt the downloads it still matches.
    [[ ${3:-} == true ]] || exit 0
    # apt checks this index against Ubuntu's signing key, then every package against the index.
    sudo rm -rf "$index" "$online"
    sudo mkdir -p "$index"
    sudo cp -r "$store/dists" "$index/"
    sudo cp -a "$sources" "$online"
    sudo find "$sources" -type f ! -name ubuntu.sources -delete
    sudo sed -i "s|^URIs:.*|URIs: file:$index|" "$sources/ubuntu.sources"
    {
      # The index is as old as the saved set. Its signature still has to verify.
      echo 'Acquire::Check-Valid-Until "false";'
      # Only uncompressed package lists are saved, under their plain names.
      echo 'Acquire::By-Hash "no";'
      echo 'Acquire::IndexTargets::deb::Packages::CompressionTypes "uncompressed";'
      apt-config dump | sed -n 's/^Acquire::IndexTargets::deb::\([^: ]*\) "";$/\1/p' | grep -vx Packages |
        sed 's/.*/Acquire::IndexTargets::deb::&::DefaultEnabled "false";/'
    } | sudo tee /etc/apt/apt.conf.d/99saved-index >/dev/null
    ;;
  online)
    sudo rm -f /etc/apt/apt.conf.d/99saved-index
    [[ ! -d $online ]] || { sudo rm -rf "$sources" && sudo mv "$online" "$sources"; }
    ;;
  save)
    sudo apt-get autoclean
    mkdir -p "$store"
    rm -rf "$store/dists" "$store"/*.deb
    find /var/cache/apt/archives -maxdepth 1 -name '*.deb' -exec cp -t "$store" {} +
    apt-get indextargets --format '$(ORIGIN)|$(RELEASE)|$(METAKEY)|$(FILENAME)' 'Created-By: Packages' |
      while IFS='|' read -r origin release key file; do
        [[ $origin == Ubuntu && -e $file ]] || continue
        mkdir -p "$store/dists/$release/${key%/*}"
        /usr/lib/apt/apt-helper cat-file "$file" > "$store/dists/$release/$key"
        cp "${file%%_dists_*}_dists_${release}_InRelease" "$store/dists/$release/InRelease"
      done
    echo "Saved $(find "$store" -maxdepth 1 -name '*.deb' | wc -l) packages and $(find "$store/dists" -name Packages | wc -l) index files"
    ;;
  *) echo "Unknown command: $1" >&2; exit 1 ;;
esac

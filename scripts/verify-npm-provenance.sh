#!/usr/bin/env bash
# Checks that every npm release semantic-release tagged on HEAD carries an SLSA
# provenance attestation, including the @klex/machine platform packages, and
# that npm verifies the registry signatures and attestations of each release.
set -euo pipefail

mapfile -t tags < <(git tag --points-at HEAD --list '@*-v*')
if [[ ${#tags[@]} -eq 0 ]]; then
  echo 'No npm package was released from this commit'
  exit 0
fi

released=()
specs=()
for tag in "${tags[@]}"; do
  spec="${tag%-v*}@${tag##*-v}"
  released+=("$spec")
  specs+=("$spec")
done

attestation() {
  npm view "$1" dist.attestations.provenance.predicateType 2> /dev/null || true
}

for attempt in 1 2 3 4 5 6; do
  [[ -n "$(npm view "${released[0]}" version 2> /dev/null || true)" ]] && break
  sleep $((attempt * 10))
done

optional=''
platforms=''
for spec in "${released[@]}"; do
  if [[ "$spec" == @klex/machine@* ]]; then
    optional="$(npm view "$spec" optionalDependencies --json)"
    platforms="$(jq -er 'to_entries | select(length > 0) | .[] | "\(.key)@\(.value)"' <<< "$optional")" || {
      echo "$spec lists no platform packages" >&2
      exit 1
    }
    mapfile -t -O "${#specs[@]}" specs <<< "$platforms"
  fi
done

missing=()
for spec in "${specs[@]}"; do
  predicate=''
  for attempt in 1 2 3 4 5 6; do
    predicate="$(attestation "$spec")"
    [[ -n "$predicate" ]] && break
    sleep $((attempt * 10))
  done
  if [[ "$predicate" == 'https://slsa.dev/provenance/v1' ]]; then
    echo "$spec has SLSA provenance"
  else
    missing+=("$spec")
  fi
done
if [[ ${#missing[@]} -gt 0 ]]; then
  echo "Published without SLSA provenance: ${missing[*]}" >&2
  exit 1
fi

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
npm init --yes > /dev/null
# --force installs platform packages built for other operating systems and CPUs,
# so their signatures and attestations are audited too. Nothing is executed.
npm install --force --ignore-scripts --no-audit --no-fund "${specs[@]}"
npm audit signatures

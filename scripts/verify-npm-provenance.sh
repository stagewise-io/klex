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
for tag in "${tags[@]}"; do
  released+=("${tag%-v*}@${tag##*-v}")
done

# npm accepts a publish before the registry serves it; a version can take
# several minutes to appear, so every spec shares one visibility deadline.
deadline=$((SECONDS + ${NPM_VISIBILITY_TIMEOUT_SECONDS:-900}))

visible() {
  [[ -n "$(npm view "$1" version 2> /dev/null || true)" ]]
}

invisible=()
wait_visible() {
  local spec
  for spec in "$@"; do
    until visible "$spec"; do
      if ((SECONDS >= deadline)); then
        invisible+=("$spec")
        continue 2
      fi
      sleep 15
    done
    specs+=("$spec")
  done
}

specs=()
wait_visible "${released[@]}"

platforms=()
for spec in "${specs[@]}"; do
  if [[ "$spec" == @klex/machine@* ]]; then
    optional="$(npm view "$spec" optionalDependencies --json)"
    listed="$(jq -er 'to_entries | select(length > 0) | .[] | "\(.key)@\(.value)"' <<< "$optional")" || {
      echo "$spec lists no platform packages" >&2
      exit 1
    }
    mapfile -t platforms <<< "$listed"
  fi
done
wait_visible "${platforms[@]}"

attestation() {
  npm view "$1" dist.attestations.provenance.predicateType 2> /dev/null || true
}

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

if [[ ${#invisible[@]} -gt 0 ]]; then
  echo "Not yet visible on the registry: ${invisible[*]}" >&2
fi
if [[ ${#missing[@]} -gt 0 ]]; then
  echo "Visible without SLSA provenance: ${missing[*]}" >&2
fi
if [[ ${#invisible[@]} -gt 0 || ${#missing[@]} -gt 0 ]]; then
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

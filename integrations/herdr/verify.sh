#!/usr/bin/env bash
# Verifies veyor.toml's detection rules against the terminal fixtures using
# `herdr agent explain --file`, entirely inside a throwaway config sandbox.
#
# herdr (as of 0.7.4) only loads agent-detection overrides for ids in its
# known catalog, so the sandbox registers the rules under a borrowed catalog
# id ("maki") purely for evaluation. Once herdr accepts custom ids, drop the
# sed and verify under "veyor" directly.
set -euo pipefail
cd "$(dirname "$0")"

sandbox="$(mktemp -d)"
trap 'rm -rf "$sandbox"' EXIT
mkdir -p "$sandbox/herdr/agent-detection"
sed 's/^id = "veyor"/id = "maki"/; s/^aliases = .*/aliases = []/' veyor.toml \
  > "$sandbox/herdr/agent-detection/maki.toml"

expected() {
  case "$1" in
    working | heartbeat) echo working ;;
    blocked-question | blocked-accept) echo blocked ;;
    settled) echo idle ;;
  esac
}

fail=0
for fixture in working heartbeat blocked-question blocked-accept settled; do
  state="$(XDG_CONFIG_HOME="$sandbox" herdr agent explain \
    --file "fixtures/$fixture.txt" --agent maki --json |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["state"])')"
  if [[ "$state" == "$(expected "$fixture")" ]]; then
    echo "ok   $fixture -> $state"
  else
    echo "FAIL $fixture -> $state (expected $(expected "$fixture"))"
    fail=1
  fi
done
exit "$fail"

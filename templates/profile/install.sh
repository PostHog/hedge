#!/bin/sh
set -eu
dir=$(cd "$(dirname "$0")" && pwd -P)
file=hedge.json
[ -f "$dir/$file" ] || [ ! -f "$dir/fleet.json" ] || file=fleet.json
engine_slug=PostHog/hedge
engine=$(tr -d '\r\n' <"$dir/$file" |
  sed -n 's/.*"engine"[[:space:]]*:[[:space:]]*{\([^}]*\)}.*/\1/p')
ref=$(printf '%s' "$engine" | sed -n 's/.*"ref"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
case "$ref" in
  "" | *[!A-Za-z0-9._/-]*) echo "Hedge: $file needs an engine ref, such as v0.1.0." >&2; exit 1 ;;
esac
if printf '%s' "$engine" | grep -q '"channel"[[:space:]]*:[[:space:]]*"track"'; then ref=stable; fi
script=$(mktemp)
trap 'rm -f "$script"' EXIT
url="https://raw.githubusercontent.com/$engine_slug/3eb9856d8dc12fc7968aac5da4f55fb79591c594/get.sh"
if ! curl -fsSL "$url" -o "$script"; then
  # While the engine repository is private, a signed-in gh can still fetch it.
  if ! command -v gh >/dev/null 2>&1 || ! gh api "repos/$engine_slug/contents/get.sh?ref=3eb9856d8dc12fc7968aac5da4f55fb79591c594" --jq '.content | @base64d' >"$script"; then
    echo "Hedge: could not download $url." >&2
    exit 1
  fi
fi
sh "$script" --profile-ref "$ref" --profile "$dir"

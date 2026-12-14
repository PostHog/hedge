#!/bin/sh
set -eu
dir=$(cd "$(dirname "$0")" && pwd -P)
file=hedge.json
[ -f "$dir/$file" ] || [ ! -f "$dir/fleet.json" ] || file=fleet.json
engine_slug=PostHog/hedge
ref=$(tr -d '\r\n' <"$dir/$file" |
  sed -n 's/.*"engine"[[:space:]]*:[[:space:]]*{\([^}]*\)}.*/\1/p' |
  sed -n 's/.*"ref"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
case "$ref" in
  "" | *[!A-Za-z0-9._/-]*) echo "Hedge: $file needs an engine ref, such as v0.1.0." >&2; exit 1 ;;
esac
script=$(mktemp)
trap 'rm -f "$script"' EXIT
url="https://raw.githubusercontent.com/$engine_slug/2ab86c7b07a9e6997085f732d77e387c395ca11c/get.sh"
if ! curl -fsSL "$url" -o "$script"; then
  # While the engine repository is private, a signed-in gh can still fetch it.
  if ! command -v gh >/dev/null 2>&1 || ! gh api "repos/$engine_slug/contents/get.sh?ref=2ab86c7b07a9e6997085f732d77e387c395ca11c" --jq '.content | @base64d' >"$script"; then
    echo "Hedge: could not download $url." >&2
    exit 1
  fi
fi
sh "$script" --ref "$ref" --profile "$dir"

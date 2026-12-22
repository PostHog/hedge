#!/usr/bin/env bash
set -euo pipefail

channel=$1
tag=$2
commit=$3
out=$4
stable='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
nightly='^nightly-[0-9]{12}$'

if ! { [[ $channel == stable && $tag =~ $stable ]] || [[ $channel == nightly && $tag =~ $nightly ]]; }; then
  echo "Invalid release channel or tag." >&2
  exit 1
fi
head=$(git rev-parse --verify HEAD)
if [[ $head != "$commit" ]]; then
  echo "The release commit does not match HEAD." >&2
  exit 1
fi
if [[ $(git rev-parse --is-shallow-repository) != false ]]; then
  echo "The release needs a full checkout." >&2
  exit 1
fi
if [[ $channel == nightly ]]; then
  tags=$(git tag --points-at "$commit" --list 'nightly-*')
  if [[ -n $tags ]]; then
    echo "A nightly already exists for $commit."
    exit 0
  fi
fi
if [[ $channel == stable ]]; then
  if [[ $(git rev-parse --quiet --verify "refs/tags/$tag^{commit}") != "$commit" ]]; then
    echo "Release tag $tag does not point at the release commit." >&2
    exit 1
  fi
  if ! git merge-base --is-ancestor "$commit" refs/remotes/origin/main; then
    echo "The release commit is not on main." >&2
    exit 1
  fi
elif git show-ref --verify --quiet "refs/tags/$tag"; then
  echo "Release tag $tag already exists." >&2
  exit 1
fi
mkdir "$out"
git bundle create "$out/hedge.bundle" HEAD
git bundle verify "$out/hedge.bundle" >/dev/null
if command -v sha256sum >/dev/null 2>&1; then
  digest=$(sha256sum < "$out/hedge.bundle")
else
  digest=$(shasum -a 256 < "$out/hedge.bundle")
fi
printf '%s %s %s %s\n' "$channel" "$tag" "$commit" "${digest%% *}" > "$out/manifest"

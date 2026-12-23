#!/bin/sh
# A sandbox gh for the fresh-Linux-user proof: a signed-in GitHub account
# hedge-proof whose repos are bare repos under the proof's work folder.
# fresh-linux.sh installs it with the two paths below filled in.
#
#   gh <the calls hedge setup, hedge apply, and install.sh make>
set -eu

state=__STATE__
engine_git=__ENGINE_GIT__
login=hedge-proof
email=hedge-proof@users.noreply.github.com
scopes="'repo', 'read:org', 'admin:public_key', 'admin:ssh_signing_key', 'workflow'"

printf '%s: gh %s\n' "$(id -un)" "$*" >>"$state/calls.log"

refuse() {
  printf '%s\n' "$1" >&2
  exit 1
}

keys() {
  file="$state/keys-$1"
  [ "$2" = ".[].key" ] || refuse "hedge-proof sandbox gh: api user keys only answers --jq .[].key"
  cat "$file"
}

contents() {
  file=${1#repos/PostHog/hedge/contents/}
  ref=main
  case "$file" in
    *"?ref="*) ref=${file#*\?ref=}; file=${file%%\?*} ;;
  esac
  [ "$engine_git" != none ] || refuse "HTTP 404: Not Found (https://api.github.com/$1)"
  git -c safe.directory='*' --git-dir="$engine_git" show "$ref:$file" 2>/dev/null || refuse "HTTP 404: Not Found (https://api.github.com/$1)"
}

api() {
  path=
  jq=
  while [ $# -gt 0 ]; do
    case "$1" in
      --jq | -q) jq=$2; shift 2 ;;
      -H | --header | -X | --method | --input | -f | -F | --field | --raw-field) shift 2 ;;
      -*) shift ;;
      *) [ -n "$path" ] || path=$1; shift ;;
    esac
  done
  case "$path" in
    user)
      if [ "$jq" = .login ]; then
        echo "$login"
      else
        printf '{"login":"%s","id":1000001,"name":null,"email":null}\n' "$login"
      fi ;;
    user/emails) printf '[{"email":"%s","primary":true,"verified":true,"visibility":"public"}]\n' "$email" ;;
    user/keys) keys authentication "$jq" ;;
    user/ssh_signing_keys) keys signing "$jq" ;;
    user/memberships/orgs/*) refuse "HTTP 404: Not Found (https://api.github.com/$path)" ;;
    repos/"$login"/"$login"-hedge)
      [ "$jq" = '[.full_name, .owner.type] | @tsv' ] || refuse "hedge-proof sandbox gh: unsupported repository query"
      [ -d "$state/remotes/${path#repos/}.git" ] || refuse "HTTP 404: Not Found (https://api.github.com/$path)"
      printf '%s\tUser\n' "${path#repos/}" ;;
    repos/PostHog/hedge/contents/*) contents "$path" ;;
    *) refuse "hedge-proof sandbox gh: api $path is not part of the proof" ;;
  esac
}

listed() {
  owner=$1
  [ "$owner" = "$login" ] || refuse "GraphQL: Could not resolve to a RepositoryOwner with the login of '$owner'. (repositoryOwner)"
  printf '['
  first=1
  for bare in "$state/remotes/$owner"/*.git; do
    [ -d "$bare" ] || continue
    repo=$(basename "$bare" .git)
    topics=null
    [ ! -f "$bare/topics" ] || topics="[$(sed 's/.*/{"name":"&"}/' "$bare/topics" | paste -sd, -)]"
    [ "$first" = 1 ] || printf ','
    printf '{"nameWithOwner":"%s/%s","repositoryTopics":%s}' "$owner" "$repo" "$topics"
    first=0
  done
  printf ']\n'
}

repo() {
  [ "$1" != list ] || { listed "${2:-}"; return; }
  name=${2:-}
  case "$name" in
    "$login"/*) ;;
    *) refuse "GraphQL: Could not resolve to a Repository with the name '$name'. (repository)" ;;
  esac
  case "$1" in
    view)
      [ -d "$state/remotes/$name.git" ] || refuse "GraphQL: Could not resolve to a Repository with the name '$name'. (repository)"
      printf '{"name":"%s"}\n' "${name#*/}" ;;
    create)
      [ ! -e "$state/remotes/$name.git" ] || refuse "GraphQL: Name already exists on this account (createRepository)"
      git init -q --bare -b main "$state/remotes/$name.git"
      echo "✓ Created repository $name on GitHub (hedge-proof sandbox)" ;;
    edit)
      [ -d "$state/remotes/$name.git" ] && [ "${3:-}" = --add-topic ] || refuse "hedge-proof sandbox gh: repo edit $* is not part of the proof"
      echo "$4" >>"$state/remotes/$name.git/topics" ;;
    *) refuse "hedge-proof sandbox gh: repo $1 is not part of the proof" ;;
  esac
}

ssh_key() {
  [ "${1:-}" = add ] || refuse "hedge-proof sandbox gh: ssh-key ${1:-} is not part of the proof"
  file=$2
  type=authentication
  shift 2
  while [ $# -gt 0 ]; do
    case "$1" in
      --type) type=$2; shift 2 ;;
      *) shift ;;
    esac
  done
  cut -d' ' -f1-2 "$file" >>"$state/keys-$type"
  echo "✓ Public key added to your account (hedge-proof sandbox)"
}

case "${1:-}" in
  --version) echo "gh version 0.0.0 (hedge-proof sandbox)" ;;
  auth)
    case "${2:-}" in
      status) printf 'github.com\n  ✓ Logged in to github.com account %s (hedge-proof sandbox)\n  - Active account: true\n  - Token scopes: %s\n' "$login" "$scopes" ;;
      setup-git) ;;
      *) refuse "hedge-proof sandbox gh: auth ${2:-} is not part of the proof" ;;
    esac ;;
  api) shift; api "$@" ;;
  repo) shift; repo "$@" ;;
  ssh-key) shift; ssh_key "$@" ;;
  pr) [ "${2:-}" = list ] || refuse "hedge-proof sandbox gh: pr ${2:-} is not part of the proof"; echo 0 ;;
  *) refuse "hedge-proof sandbox gh: $* is not part of the proof" ;;
esac

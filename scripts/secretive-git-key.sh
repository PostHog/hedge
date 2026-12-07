#!/bin/sh
socket="$HOME/Library/Containers/com.maxgoedjen.Secretive.SecretAgent/Data/socket.ssh"
if [ "${1:-}" = ssh ]; then
  shift
  HEDGE_SECRETIVE_AGENT=$socket exec ssh -o 'IdentityAgent=${HEDGE_SECRETIVE_AGENT}' -o IdentitiesOnly=yes "$@"
fi
SSH_AUTH_SOCK=$socket exec ssh-keygen "$@"

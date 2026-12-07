#!/bin/sh
socket="$HOME/Library/Containers/com.maxgoedjen.Secretive.SecretAgent/Data/socket.ssh"
if [ "${1:-}" = ssh ]; then
  shift
  exec ssh -o IdentityAgent="$socket" -o IdentitiesOnly=yes "$@"
fi
SSH_AUTH_SOCK=$socket exec ssh-keygen "$@"

#!/bin/sh
SSH_AUTH_SOCK="$HOME/Library/Containers/com.maxgoedjen.Secretive.SecretAgent/Data/socket.ssh"
export SSH_AUTH_SOCK
if [ "${1:-}" = ssh ]; then
  shift
  exec ssh -o IdentityAgent=SSH_AUTH_SOCK -o IdentitiesOnly=yes "$@"
fi
exec ssh-keygen "$@"

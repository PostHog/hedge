#!/bin/sh
socket="$HOME/Library/Containers/com.maxgoedjen.Secretive.SecretAgent/Data/socket.ssh"
case "${1:-}" in
  ssh)
    shift
    case " $* " in
      *"@github.com "*) ;;
      *) exec ssh "$@" ;;
    esac
    HEDGE_SECRETIVE_AGENT=$socket exec ssh -o 'IdentityAgent=${HEDGE_SECRETIVE_AGENT}' -o IdentitiesOnly=yes -i "$HOME/.config/hedge/secretive-key.pub" "$@"
    ;;
  keys) SSH_AUTH_SOCK=$socket exec ssh-add -L ;;
  *) SSH_AUTH_SOCK=$socket exec ssh-keygen "$@" ;;
esac

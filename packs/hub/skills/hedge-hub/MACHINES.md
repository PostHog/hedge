## Change one machine

Put shared setup in the profile and roll it out. Keep a value for one machine
in that machine's own local files, outside the profile. To add a devbox, run
`hedge machine add <ssh name>` on the hub: it sets the host up as a devbox and
lists it. The host is a Coder workspace or a plain Linux machine that the hub
reaches over SSH. A plain Linux machine also needs an SSH host for the hub,
named as in the profile, as `SETUP.md` step 9 says. `hedge devbox add` is the
same command on an older engine.

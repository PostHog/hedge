# Cut a Hedge release

Stable and nightly releases start turned off. Complete [Turn releases on](#turn-releases-on)
before pushing the first tag. A tag can update older machines immediately.

## Release

1. Before every tag, repeat the [check for older installations](#turn-releases-on)
   in step 2. Stop if any machine could install the tag before approval.
2. Check the exact commit on `main` that you intend to tag. Its privacy
   check must have passed. Its signer pin must include the manifest-only
   publisher described in [Turn releases on](#turn-releases-on). An older
   commit runs its own workflow even after the pins on `main` change.
3. Tag that commit and push the tag. Only repository administrators can
   create `v*` tags.

   ```sh
   git tag -a v1.2.3 -m "Hedge 1.2.3"
   git push origin v1.2.3
   ```

4. Approve the card in Slack. [The release gate](../.stamphog/README.md#release-gate)
   says who can approve.

The workflow refuses a commit outside the history of `main`. Machines on
signed channels wait for publication. Never move or reuse a release tag.

The publisher uploads two files.

- `manifest`: the channel, tag and full commit ID.
- `manifest.sigstore.json`: the GitHub attestation for the manifest.

## Try a release on one machine

`hedge update --channel stable` moves one machine to signed releases. Later
updates stay on them and in the same major version. Run the same command to take
a new major. `--channel nightly` follows nightlies.

The updater verifies the manifest against the pinned signing workflow, source
ref and commit. It checks that the advertised tag points to the signed commit
and fetches only that commit at depth one. Git stops history at that commit.
The updater needs a GitHub CLI with
`gh attestation verify --signer-digest`.

Removing the local pin restores the profile's channel. Only do this to
return to unsigned updates. First confirm that the profile uses
`"channel": "track"` and `"ref": "main"`. Stop if it uses the old
`release` channel. With no update running, run
`git -C ~/.local/share/hedge/engine config --unset hedge.release` for the
default installation. Use the actual engine directory for a custom install.

## Turn releases on

1. Keep both release variables unset until the [signer pin change](#change-the-signer)
   has merged. Pin both workflows and the updater to the merge commit that
   introduced the manifest-only publisher or a later commit on `main`.
   Check that the pinned publish action uploads only `manifest` and
   `manifest.sigstore.json`. The previous signer accepts tag pushes and
   schedules, publishes the full history and writes an incompatible manifest.
2. Check every installation before pushing any `v*` tag. The old `release`
   channel installs tags before approval. For each such profile, set
   `engine.channel` to `track` and `engine.ref` to `main` in `hedge.json`.
   Sync the profile to each machine. From the reviewed checkout on `main`,
   run `sh get.sh --ref main --install-only` on each old installation.
   Run `hedge update` and confirm that the engine follows main.
   This temporary step still trusts `main`. Stop if a machine is unreachable
   or any installation still follows unsigned tags.
3. Configure the `Release` environment for `v*` tags. Confirm that the release
   gate is active. Removing required GitHub reviewers needs separate approval.
4. Set the repository variable `HEDGE_STABLE_RELEASES` to `enabled`.
   `HEDGE_NIGHTLY_RELEASES` turns on nightlies, which need no approval.

To stop publishing, unset the variable and cancel the run.

## Change the signer

`release.yml` runs the signing workflow at a fixed commit, and the updater trusts
only that commit. A change to the signing workflows, the publish action or
`package-release.sh` has no effect until both name its commit on `main`:

1. Merge the signing code with the existing signer pins.
2. For the first release, set both workflow references in `release.yml` and the
   signer in `src/release.ts` to the merged commit in a follow-up pull request.

For later rotations, first ship an updater that trusts both signer commits.
Sign that transition release with the old signer. Keep the old signer active
until each machine has installed the transition and can verify the new signer.
An offline machine that missed the transition cannot select it automatically
after the switch. Before rotating, test recovery on a copy of that old client.
If a machine missed the switch, stop and report it. Reinstall only from an
independently verified transition release. Keep signature checks enabled.

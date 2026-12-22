# Cut a Hedge release

Push a version tag, then approve the release in Slack. The workflow signs and
publishes it. Stable and nightly releases start turned off.

## Release

1. Tag a commit on `main` and push the tag. Only repository administrators can
   create `v*` tags.

   ```sh
   git tag -a v1.2.3 -m "Hedge 1.2.3"
   git push origin v1.2.3
   ```

2. Approve the card in Slack. [The release gate](../.stamphog/README.md#release-gate)
   says who can approve.

The workflow refuses a commit that is not on `main`. Until the release is
published, machines ignore the tag. To drop a rejected release, delete its tag.

A release has three files:

- `hedge.bundle`: the Git history of the released commit.
- `manifest`: the channel, tag, commit and SHA-256 of the bundle.
- `manifest.sigstore.json`: the GitHub attestation for the manifest.

## Try a release on one machine

`hedge update --channel stable` moves one machine to signed releases. Later
updates stay on them and in the same major version. Run the same command to take
a new major. `--channel nightly` follows nightlies.

The updater checks the signing workflow and its commit, the tag, the released
commit and the checksum before it moves the engine. It needs a GitHub CLI with
`gh attestation verify --signer-digest`.

To follow `main` again, run
`git -C ~/.local/share/hedge/engine config --unset hedge.release`.

Machines that did not ask for a channel do not check signatures. A machine on
the older release channel installs a `v*` tag as soon as it exists, before the
approval. Move those machines before the first tag.

## Turn releases on

1. In the `Release` environment, allow the tags `v*` and remove the branch
   `first-stable`. Turn on the release gate and remove the required reviewers.
2. Set the repository variable `HEDGE_STABLE_RELEASES` to `enabled`.
   `HEDGE_NIGHTLY_RELEASES` turns on nightlies, which need no approval.

To stop publishing, unset the variable and cancel the run.

## Change the signer

`release.yml` runs the signing workflow at a fixed commit, and the updater trusts
only that commit. A change to the signing workflows, the publish action or
`package-release.sh` has no effect until both name its commit on `main`:

1. Merge the change.
2. In a second pull request, set the new commit in `release.yml` and in
   `src/release.ts`.

After the first release, installed machines trust the old commit. Then release an
updater that trusts both commits before you switch `release.yml`.

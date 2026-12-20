# Cut a Hedge release

A stable release needs a maintainer to start it and a reviewer to approve it.
A nightly is a prerelease. The scheduled job runs every six hours and skips
a commit that already has a nightly tag. Both jobs start disabled.

## Before the first release

1. In the repository settings, create the `Release` environment. Allow
   deployments from `main` only. Require a maintainer to review each run.
   Enable **Prevent self-review** and disable administrator bypass. Have
   another maintainer available to approve the run. A new environment
   has no required reviewers until you configure them.
2. Restrict creation, updates and deletion of release tags to the release
   process. Enable immutable releases. Do not give the entire GitHub
   Actions app a tag ruleset exception and assume it protects one workflow.
   Older clients trust version tags without checking any signature until
   they run the updated installer or updater. The first stable release
   must contain the verified updater. Treat its tag as a deployment.
3. Confirm the signing workflows in `release.yml` point to the reviewed
   commit and the installer trusts the same commit. Keep that commit in
   the repository history. Use a merge commit to land changes to the signer.
4. After approval, set the repository variable `HEDGE_STABLE_RELEASES` to
   `enabled`. Enable `HEDGE_NIGHTLY_RELEASES` separately when the nightly
   channel is ready.

## Publish

In Actions, select **Release Hedge** and **Run workflow**. Select `main`
and enter an unused version such as `v1.2.3`. Check the commit and version
before approving the deployment. A new merge does not change a pending run.

The workflow publishes three files.

- `hedge.bundle` contains the Git history at the selected commit.
- `manifest` contains one line with the channel, tag, full commit ID and
  SHA-256 of the bundle, separated by single spaces.
- `manifest.sigstore.json` is the GitHub attestation for the manifest.

The signing workflow checks out its own packaging code at its pinned
revision. It verifies the attestation before publishing. Stable tags use
`vMAJOR.MINOR.PATCH`. Nightlies use `nightly-YYYYMMDDhhmm` in UTC and
never become the latest stable release.

## Stop publishing

Unset the variable for the affected channel and cancel any run in progress.
This leaves existing releases available. Ship a fix under a new version.
Never move an existing tag. Before changing a signer pin, distribute a
verified client that trusts the new signer through the old signing workflow.

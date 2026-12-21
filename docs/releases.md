# Cut a Hedge release

A stable release needs a maintainer to start it and a reviewer to approve it.
A nightly is a prerelease. The scheduled job runs every six hours and skips
a commit that already has a nightly tag. Both jobs start disabled.

## Before the first release

1. In the repository settings, create the `Release` environment. Allow
   deployments from `main` and the protected `first-stable` branch. Require a maintainer to review each run.
   Enable **Prevent self-review** and disable administrator bypass. Have
   another maintainer available to approve the run. A new environment
   has no required reviewers until you configure them.
2. Enable immutable releases and block updates and deletion of release
   tags. The default Actions token can create a tag. A tag creation rule
   that exempts the GitHub Actions app applies to all workflows. It cannot
   limit creation to the release job. A writer can still create a version
   tag that old clients would install without verifying it. Check for old
   clients that follow tags and pause their scheduled updates until they
   can run the pinned installer. Keep creation blocked during this step.
   Keep scheduled releases disabled throughout the cutover.
3. Confirm the signing workflows in `release.yml` point to the reviewed
   commit and the installer trusts the same commit. For future signer
   changes, land the signer first and pin its squash commit in a separate PR.
4. After approval, set the repository variable `HEDGE_STABLE_RELEASES` to
   `enabled`. Enable `HEDGE_NIGHTLY_RELEASES` separately when the nightly
   channel is ready.

## First stable only

Land the disabled publisher first. Keep the installer pull request open.
After approval to publish, create the protected `first-stable` branch at
the reviewed installer head. Require a second maintainer to check that
exact commit in the Release environment. Run **Release Hedge** on that
branch with version `v1.1.0`. Only this version accepts that branch as
the source. All other versions require `main`.

Keep the installer pull request at that commit. Target it at `main` and
run its cutover checks on Linux and macOS. Each check installs the release
into a temporary checkout and compares its verified commit with the pull
request head. Require both checks and rollout approval before merging.
If verification fails, stop the cutover. Keep the previous links and
investigate the signed release. Never edit or replace published assets.

Remove `first-stable` from the environment's allowed branches after the
cutover. Leave only `main`.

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

## Install and update

The immutable `v1.1.0` tag keeps the original installer and signer commits
reachable after the squash merge. CI requires each pin to be in the history
of the tested checkout or that release. It also compares each pinned file
with the tested copy. For later updates, pin commits already on `main`.

The one-line command in the README pins the bootstrap to a full commit ID.
Use a copy of that command you trust. A link to the default branch can
change before the first byte runs. The bootstrap checks the SHA-256 of
the release verifier and its lock helper before it runs either file.

The verifier uses GitHub CLI to check the manifest against the expected
signing workflow, its revision, the source commit and the required branch.
It rejects self-hosted runners. It checks the Git bundle checksum and
commit before checkout. Use a current GitHub CLI with attestation support.
The verification needs network access to the Sigstore trust roots.

New machines follow stable. An old tracking client takes one last update
from main using its old code. The apply step starts the new updater. It
selects the newest stable release and records the verified tag and commit
in the local engine checkout. It leaves the shared profile alone.
If no eligible release exists, the update stops before applying the profile.
The next update retries. A failed verification also stops the update.
The first stable release must include this updater. Do not direct users
to the new install command until that release has passed verification.
The older v1.0.0 release has no signed assets and is ineligible.

An explicit `get.sh --ref vX.Y.Z` installs only that verified version.
The installer stops if the version is missing, unsigned or older than the
installed stable version. A profile on the release channel sets a minimum
version within its major until the machine records its own verified pin.
A profile pinned to v1.0.0 can take a verified v1 release but cannot
automatically move to v2.

Run `hedge update` to take fixes within the installed major version.
Run `hedge update --channel nightly` on one machine to try nightly builds.
Run `hedge update --channel stable` to return to the latest stable release
or accept a new major version. A failed switch leaves the previous choice.

An old profile's `install.sh` can run before Hedge starts. If it downloads
`get.sh` from a branch or a profile ref, stop. Do not run it as dotfiles.
Report the stale installer to the profile maintainer. Hedge leaves custom
profile scripts unchanged.

Profile pulls, approved external pack sources and third-party tools have
their own trust policies. Remote
engine forks cannot use the official release channel. Use a separate local
checkout for development.

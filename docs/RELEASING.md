# Releasing PSAP Control Center

Open feature and fix PRs against `development`. Release Please reads conventional
commits on that branch and opens a PR updating the changelog and version files.
A `fix:` proposes a patch, a `feat:` proposes a minor release, and `feat!:` or
a `BREAKING CHANGE:` footer proposes a major release.

## Promote a version

1. Review and merge the Release Please PR into `development`. Test that version
   on dev. The release PR retains its `autorelease: pending` label until publication.
2. Open a PR from this repository's `development` branch to `main`. Obtain the
   required approval and choose **Create a merge commit**. If production has a
   hotfix, merge it back into development and test the combined tree first.
3. On `main`, the release workflow checks that the prepared version is included
   and that the promoted development tree matches production. It builds the
   frontend and backend from the production merge and pushes their exact
   (`v1.8.1`), minor (`v1.8`), and major (`v1`) Quay tags. After both images
   succeed, it publishes the GitHub Release using the reviewed changelog.
   The Git tag points to the promoted development commit, which is in the
   history of both branches and has the same tree as the production merge.
   Release Please uses this commit as the starting point for the next changelog.

The independent dev and production image workflows continue to publish their
usual deployment tags. A promotion with the current release version updates
production through the ordinary deployment workflow. To retry an interrupted
versioned release, run **Release Please** on `main` from the Actions tab.

## Branch policy

`main` requires the **Development promotion** status and one approving review.
GitHub evaluates the source branch name and repository. Feature and fork PRs
target `development`. Repository administrators retain the branch-protection
bypass for exceptions. After an emergency production fix, sync it to development.

## Repository configuration

The preparation workflow uses the repository `GITHUB_TOKEN` by default. Set
`RELEASE_PLEASE_TOKEN` to a suitably scoped GitHub App or personal access token
if bot-created PRs need to trigger additional workflows. Quay publication uses
the existing `QUAY_CONTROL_CENTER_USERNAME` and `QUAY_CONTROL_CENTER_PASSWORD`
repository secrets. The OpenShift image-updater CLI version is managed separately.

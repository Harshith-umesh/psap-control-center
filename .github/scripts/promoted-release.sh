#!/usr/bin/env bash
# Identify the reviewed development tree that introduced this production version.
set -euo pipefail
manifest=.release-please-manifest.json
version_at() { git show "$1:$manifest" | jq -er '.["."]'; }
version=$(version_at HEAD)
[[ $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || {
  echo "Invalid release version: $version" >&2; exit 1;
}
tag="psap-control-center-v$version"
# A retry on a later main commit must use the original promotion.
promotion=$(git log -1 --first-parent --format=%H HEAD -- "$manifest")
existing=$(git rev-parse -q --verify "refs/tags/$tag^{commit}" || true)
if [[ -n $existing ]] && git merge-base --is-ancestor "$existing" "$promotion"; then
  published=true
else
  published=false
fi
if [[ $published == false ]]; then
  [[ -z $existing ]] || { echo "$tag already points outside this promotion" >&2; exit 1; }
  source_sha=$(git rev-parse --verify "$promotion^2") || {
    echo "Publish a prepared version using a development-to-main merge commit." >&2; exit 1;
  }
  git merge-base --is-ancestor "$source_sha" refs/remotes/origin/development || {
    echo "The source of the release merge is outside development history." >&2; exit 1;
  }
  git diff --quiet "$promotion" "$source_sha" || {
    echo "The production merge and promoted development trees differ. Sync main into development first." >&2; exit 1;
  }
  previous=$(version_at "$promotion^1")
  [[ $(printf '%s\n' "$version" "$previous" | sort -V | tail -1) == "$version" && $previous != "$version" ]] || {
    echo "Expected a version newer than $previous" >&2; exit 1;
  }
else
  source_sha=$existing
fi
{
  echo "published=$published"
  echo "version=$version"
  echo "major=${version%%.*}"
  echo "series=${version%.*}"
  echo "tag=$tag"
  echo "promotion=$promotion"
  echo "source_sha=$source_sha"
} >> "$GITHUB_OUTPUT"

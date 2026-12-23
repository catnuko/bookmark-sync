#!/usr/bin/env bash
set -euo pipefail

# release-please may return prs_created=false on a retry when the release PR
# already exists. Find that exact, pending, bot-generated version PR instead.
# Never auto-merge an arbitrary branch, human PR, or unexpected code changes.
prs=$(gh pr list --state open --base main \
  --head release-please--branches--main--components--bookmark-sync \
  --label 'autorelease: pending' \
  --json number,author,headRefOid,headRepository,files,isCrossRepository,isDraft)

if jq -e 'length == 0' <<<"$prs" >/dev/null; then
  echo "No pending release PR"
  echo "merged=false" >> "$GITHUB_OUTPUT"
  exit 0
fi

if ! jq -e --arg repo "$GH_REPO" '
  length == 1 and (.[0] |
    .author.is_bot == true and .author.login == "app/github-actions" and
    .isCrossRepository == false and .isDraft == false and
    .headRepository.nameWithOwner == $repo and
    (.files | length > 0) and
    ([.files[].path] | index("package.json") != null) and
    ([.files[].path] | index(".release-please-manifest.json") != null) and
    ([.files[].path] | index("CHANGELOG.md") != null) and
    all(.files[].path;
      . == "package.json" or . == ".release-please-manifest.json" or
      . == "CHANGELOG.md" or . == "public/manifest.json" or
      . == "public/manifest.firefox.json")
  )' <<<"$prs" >/dev/null; then
  echo "::error::Pending release PR does not match the expected bot/version-only PR"
  exit 1
fi

number=$(jq -r '.[0].number' <<<"$prs")
head=$(jq -r '.[0].headRefOid' <<<"$prs")
echo "Auto-merging release PR #$number ($head)"
gh pr merge --merge "$number" --delete-branch=false --match-head-commit "$head"
echo "merged=true" >> "$GITHUB_OUTPUT"

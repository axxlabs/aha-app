#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 Axxlabs Limited
# Build and publish the app for one channel (SPEC §7.4, §10.2), from the public repo:
#   sha-app-update release [--force]         the newest signed release-N tag → /srv/sha-app (app.sha.axxlabs.ai),
#                                            once the gateway (SHA_GATEWAY) runs it; no signed tag, nothing built
#   sha-app-update main <commit> [--force]   that commit of main → /srv/sha-app-staging (staging.app.sha.axxlabs.ai)
# release runs from sha-app-update@release.timer every 30 seconds and does nothing when its tag hasn't moved;
# main runs only when the developer asks (scripts/staging.sh in sha-root), never on a timer. `--force` rebuilds.
# The build runs in a throwaway container as this user; it only goes live if the tests pass.
set -euo pipefail
channel="${1:?usage: sha-app-update release [--force] | sha-app-update main <commit> [--force]}"
shift
commit_arg=""
force=""
for a in "$@"; do
  case "$a" in
    --force) force=--force ;;
    *) commit_arg="$a" ;;
  esac
done
SRC="${SHA_APP_SRC:-/opt/sha-app/src}"
# One run at a time on this server, whichever channel: two at once recreate the same containers (seen 2026-12-01:
# a run by hand during the timer's failed with a name conflict). A run that finds the lock taken leaves it.
exec 9>"/tmp/sha-app-update.lock"
# The timer's runs (release) leave a busy lock; one asked for by hand (main, scripts/staging.sh) waits its turn
# (seen 2026-12-03: a staging deploy during a timer run did nothing and said nothing).
if [[ $channel == main ]]; then flock 9; else flock -n 9 || exit 0; fi
case "$channel" in
  main) SITE="${SHA_APP_SITE:-/srv/sha-app-staging}" ;;
  release) SITE="${SHA_APP_SITE:-/srv/sha-app}" ;;
  *) echo "update.sh: the channel is main or release" >&2; exit 2 ;;
esac
NODE_IMAGE="docker.io/library/node@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee"  # node:22-slim, pinned

cd "$SRC"
git fetch -q --tags --prune --prune-tags origin main
number=""
ref="origin/main"
if [[ $channel == main ]]; then
  # Staging builds only the commit the developer names (scripts/staging.sh, SPEC §7.6), and only one already on main.
  [[ $commit_arg =~ ^[0-9a-f]{7,40}$ ]] || { echo "update.sh: main needs the commit to build" >&2; exit 2; }
  git cat-file -e "$commit_arg^{commit}" 2>/dev/null || { echo "update.sh: no commit $commit_arg here" >&2; exit 1; }
  git merge-base --is-ancestor "$commit_arg" origin/main || { echo "update.sh: $commit_arg isn't on main" >&2; exit 1; }
  ref="$commit_arg"
fi
if [[ $channel == release ]]; then
  # The newest release-N tag signed by a release key (SPEC §10.2), checked against the keys this server was given,
  # never against anything from the repo. No verified tag, nothing built: never main (SHA-18).
  SIGNERS="${SHA_RELEASE_SIGNERS:-/etc/sha/release-signers}"
  tags="$(git tag -l 'release-*' | sort -V -r)"
  [[ -n $tags ]] || { echo "update.sh: no release tag; nothing built" >&2; exit 1; }
  if [[ -n $tags ]]; then
    [[ -s $SIGNERS ]] || { echo "update.sh: no release keys at $SIGNERS; nothing built" >&2; exit 1; }
    for tag in $tags; do
      if git -c gpg.ssh.allowedSignersFile="$SIGNERS" verify-tag "$tag" >/dev/null 2>&1; then
        ref="refs/tags/$tag"; number="${tag#release-}"; break
      fi
      echo "update.sh: refused $tag: not signed by a release key" >&2
    done
    [[ -n $number ]] || { echo "update.sh: no release tag verifies; nothing built" >&2; exit 1; }
  fi
fi
# Deploy order (§10.2): a release's app goes live only once the gateway runs that release or a newer one.
if [[ -n $number ]]; then
  gateway="$(curl -fsS --max-time 10 "${SHA_GATEWAY:-https://gateway.sha.axxlabs.ai}/.well-known/sha-gateway.json" || true)"
  running="$(sed -n 's/.*"version": *"release \([0-9]*\).*/\1/p' <<< "$gateway")"
  if [[ -z $running || $running -lt $number ]]; then exit 0; fi  # not yet: the timer tries again
fi
commit="$(git rev-parse "$ref^{commit}")"
# A release's build is named with its number too: a tag on a commit already built from main is still built as that
# release (seen 2026-12-01: release-1 was skipped and served as hot-staging).
short="${commit:0:12}${number:+-r$number}"
mkdir -p "$SITE/releases"
current="$(basename "$(readlink "$SITE/current" 2>/dev/null || echo none)")"
if [[ $short == "$current" && $force != --force ]]; then exit 0; fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
git archive "$commit" | tar -x -C "$work"
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e SHA_BUILD="${commit:0:7}" -e SHA_RELEASE="$number" \
  -v "$work:/app" -w /app "$NODE_IMAGE" sh -c "npm ci --no-audit --no-fund && npm test && npm run build"

release="$SITE/releases/$short"
rm -rf "$release.tmp"
cp -r "$work/dist" "$release.tmp"
{
  echo "sha-app $commit${number:+ release $number}"
  echo "built $(date -u +%Y-%m-%dT%H:%M:%SZ) from https://github.com/axxlabs/sha-app"
  (cd "$release.tmp" && find . -type f -print0 | sort -z | xargs -0 sha256sum)
} > "$release.tmp/release.txt"
rm -rf "$release"
mv "$release.tmp" "$release"
ln -sfn "releases/$short" "$SITE/current.tmp"
mv -T "$SITE/current.tmp" "$SITE/current"
echo "published $short to $channel${number:+ (release $number)}"
# keep the last five builds
ls -1t "$SITE/releases" | tail -n +6 | while read -r old; do rm -rf "${SITE:?}/releases/$old"; done

#!/usr/bin/env bash
# Prepares what guest boxes need: the pinned gVisor runtime (runsc) and the file
# system the code of other people runs in. No root, safe to repeat; run again after changing this
# directory. src/guestbox.js reads the pins and computes the same image tag.
set -euo pipefail

RUNSC_VERSION=20261225.0
RUNSC_SHA512=d210c3ad2b3f05310d884e153e9a6fedd96b4a243e7756d8f5ae40137f380633a7b0c5189e62ec09fe0f9ac7f4453abd043e727abb185903e2837459851f3c59

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
share=$HOME/.local/share/agentbot
base=$share/runsc
dir=$base/$RUNSC_VERSION
tag=$(cat "$here"/{Containerfile,guest-entry,hosts,export} | sha256sum | cut -c1-12)
image=localhost/agentbot-guest:$tag
rootfs=$share/rootfs/$tag
die() { echo "guest setup: $*" >&2; exit 1; }

[[ $(uname -m) == x86_64 ]] || die "the pinned runtime is for x86_64"
for t in podman bwrap curl nsenter setpriv sha512sum tar unshare zstd systemd-run; do command -v "$t" >/dev/null || die "$t is missing"; done
grep -q "^$(id -un):" /etc/subuid || die "no subordinate uids for $(id -un) in /etc/subuid (usermod --add-subuids)"

if [[ -x $dir/runsc && -x $dir/gvisor-bin/gvisor_sentry ]]; then
  echo "runsc $RUNSC_VERSION: already in $dir"
else
  [[ ! -e $dir ]] || die "$dir exists but is incomplete; move it away and run this again"
  mkdir -p "$base"
  tarball=$base/runsc-$RUNSC_VERSION.tar.zst
  curl -fsSL -o "$tarball" "https://storage.googleapis.com/gvisor/releases/release/$RUNSC_VERSION/x86_64/gvisor.tar.zstd"
  echo "$RUNSC_SHA512  $tarball" | sha512sum --check --quiet || die "$tarball has the wrong checksum"
  # Unpacked elsewhere and renamed, so a half-done install is never used.
  new=$(mktemp -d "$base/new-XXXXXX")
  tar --zstd --no-same-owner -xf "$tarball" -C "$new"
  chmod 755 "$new"
  mv -T "$new" "$dir"
  rm -f "$tarball"
  echo "runsc $RUNSC_VERSION: installed in $dir"
fi
"$dir/runsc" --version | head -1

if [[ -d $rootfs ]]; then
  echo "image $tag: already in $rootfs"
else
  podman image exists "$image" || podman build --pull=missing -t "$image" "$here"
  mkdir -p "$share/rootfs"
  "$here/export" "$image" "$rootfs"
  podman image rm "$image" >/dev/null # the directory is all we need
  echo "image $tag: $(podman unshare du -sh "$rootfs" | cut -f1) in $rootfs"
fi
unshare --map-root-user --map-auto --mount --pid --net --cgroup --fork true || die "this kernel does not allow unprivileged user namespaces"
# A running bot keeps the runtime and image it started with until it restarts.
for old in "$base"/*; do
  [[ $old == "$dir" ]] || echo "old runtime, no longer used after a bot restart: rm -rf '$old'"
done
for old in "$share"/rootfs/*; do
  [[ $old == "$rootfs" ]] || echo "old image, no longer used: podman unshare rm -rf '$old'"
done

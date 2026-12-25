# usage.sh DIR [CGROUP MAX_KB MAX_FILES MIN_FREE_KB MAX_WRITTEN_KB]     (run by src/guestbox.js)
# Prints "<KB> <files>" for DIR. With CGROUP it repeats that about once a second
# until stdin closes (the bot is done or gone) and kills the cgroup when a limit
# is exceeded. DIR is searched as root of a user namespace, so a guest cannot hide
# files behind chmod 000. Deleted files that are still open count too, and so does
# everything ever written: overwriting one file for hours wears out the disk.
dir=$1 cg=$2 kb=$3 files=$4 floor=$5 most=$6
dev=$(stat -c %d -- "$dir") || exit 1
own=$(readlink /proc/self/ns/user)
declare -A seen
written=0

# Run as root of a jail's user namespace, the only place that may look into gVisor's processes.
# shellcheck disable=SC2016
look='for p; do
  find -L "/proc/$p/fd" -maxdepth 1 -type f -links 0 -printf "open %D %b %i\n"
  while read -r k v; do [[ $k == write_bytes: ]] && echo "wrote $p $v"; done < "/proc/$p/io"
done 2>/dev/null; true'
jails() {
  local c p ps
  for c in "$cg"/*/; do
    mapfile -t ps < "$c/cgroup.procs"
    for p in "${ps[@]}"; do
      [[ $(readlink "/proc/$p/ns/user") == "user:"* && $(readlink "/proc/$p/ns/user") != "$own" ]] || continue
      nsenter -t "$p" --user -- /usr/bin/bash -c "$look" look "${ps[@]}"
      break
    done
  done 2>/dev/null | head -n 200000
}
usage() { # reads the lines of jails()
  { ${cg:+unshare --map-root-user} find "$dir" -xdev -printf '%b %i\n'; awk -v d="$dev" '$1 == "open" && $2 == d { print $3, $4 }'; } 2>/dev/null |
    head -n $((${files:-1000000} + 200100)) | awk '!s[$2]++ { b += $1; n++ } END { print int(b / 2), n + 0 }'
}
while :; do
  seen_now=${cg:+$(jails)}
  read -r k n < <(usage <<< "$seen_now")
  (( n > 0 )) || exit 1
  echo "$k $n"
  [[ $cg ]] || exit 0
  while read -r what p v; do
    [[ $what == wrote ]] || continue
    (( written += v - ${seen[$p]:-0} ))
    seen[$p]=$v
  done <<< "$seen_now"
  read -r avail bsize < <(stat -f -c '%a %S' -- "$dir")
  if (( k > kb || n > files || written / 1024 > most || avail * bsize / 1024 < floor )); then
    echo over # first, so the bot knows why the command dies
    echo 1 > "$cg/cgroup.kill"
    exit 0
  fi
  read -r -t 0.7 _
  (( $? > 128 )) || exit 0
done

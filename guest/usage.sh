# usage.sh DIR [CGROUP MAX_KB MAX_FILES MIN_FREE_KB]     (run by src/guestbox.js)
# Prints "<KB> <files>" for DIR. With CGROUP it repeats that about once a second
# until stdin closes (the bot is done or gone) and kills the cgroup when a limit
# is exceeded. Runs as root of a user namespace, so a guest cannot hide files
# behind chmod 000. Deleted files that are still open count too.
dir=$1 cg=$2 kb=$3 files=$4 floor=$5
dev=$(stat -c %d -- "$dir") || exit 1
usage() {
  {
    find "$dir" -xdev -printf '%b %i\n'
    [[ $cg ]] && for p in $(cat "$cg"/*/cgroup.procs); do
      find -L "/proc/$p/fd" -maxdepth 1 -type f -links 0 -printf '%D %b %i\n'
    done | while read -r d b i; do [[ $d == "$dev" ]] && echo "$b $i"; done
  } 2>/dev/null | head -n $((${files:-1000000} + 100)) | awk '!s[$2]++ { b += $1; n++ } END { print int(b / 2), n + 0 }'
}
while read -r k n < <(usage); do
  (( n > 0 )) || exit 1
  echo "$k $n"
  [[ $cg ]] || exit 0
  read -r avail bsize < <(stat -f -c '%a %S' -- "$dir")
  if (( k > kb || n > files || avail * bsize / 1024 < floor )); then
    echo over # first, so the bot knows why the command dies
    echo 1 > "$cg/cgroup.kill"
    exit 0
  fi
  read -r -t 0.7 _
  (( $? > 128 )) || exit 0
done
exit 1

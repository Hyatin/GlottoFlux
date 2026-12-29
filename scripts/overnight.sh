#!/bin/bash
# Run from repository root under nice, with an empty private output directory.
set -eu
umask 077
out=${1:?private directory}
test -d "$out"
set -C
exec >"$out/status" 2>&1
echo "PID $$ started $(date -Is) revision $(git rev-parse HEAD)"
sha256sum apps/web/dist/render.js apps/web/dist/assets/player*.js scripts/night.mjs
echo "Waiting for existing soak. Resume by inspecting status, PID and audio.jsonl; never append a separate run."
for i in {1..100}; do
  if grep -q '^PASS soak' docs/evidence/id/soak.txt; then break; fi
  sleep 30
done
grep -q '^PASS soak' docs/evidence/id/soak.txt || { echo "Original soak not complete, blocked"; exit 1; }
for i in {1..12}; do
  available=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)
  temp=$(cat /sys/class/thermal/thermal_zone0/temp)
  free=$(df -Pk . | awk 'END{print $4}')
  echo "$(date -Is) available KiB $available temp mC $temp disk KiB $free"
  if (( available > 1572864 && temp < 75000 && free > 5242880 )); then
    echo "Audio start $(date -Is)"
    timeout -k 15 24600 node scripts/night.mjs audio >"$out/audio.jsonl" 2>"$out/audio.err" || { echo "Stopped $(date -Is) inspect audio.err"; exit 1; }
    echo "Done $(date -Is)"
    exit 0
  fi
  sleep 60
done
echo 'BLOCKED resource limits'
exit 1

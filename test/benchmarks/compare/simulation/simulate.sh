#!/usr/bin/env bash
set -euo pipefail

out=$1
mode=$2
shift 2
callgrind_out=/tmp/$(basename "$out")

flags=(
  --interpreted-frames-native-stack --allow-natives-syntax --expose-gc
  --hash-seed=1 --random-seed=1 --predictable --predictable-gc-schedule
  --no-concurrent-sweeping --no-minor-gc-task --max-old-space-size=4096
)
if [ "$mode" = unoptimised ]; then
  flags+=(--no-opt --always-sparkplug --no-maglev)
fi

status=0
setarch "$(uname -m)" --addr-no-randomize valgrind -q \
  --tool=callgrind --instr-atstart=no --separate-threads=no --combine-dumps=yes \
  --cache-sim=yes --I1=32768,8,64 --D1=32768,8,64 --LL=8388608,16,64 --cycle-estimation=yes \
  --deterministic-rng=yes --collect-systime=nsec --read-inline-info=yes --compress-strings=no \
  --callgrind-out-file="$callgrind_out" --log-file="$out.log" \
  node --disable-wasm-trap-handler "${flags[@]}" "$@" || status=$?
if [ -e "$callgrind_out" ]; then mv "$callgrind_out" "$out"; fi
exit "$status"

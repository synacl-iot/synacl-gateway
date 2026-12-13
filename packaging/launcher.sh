#!/bin/sh
# Launcher of a self-contained synacl-gateway build (bin/sgw and bin/synacl-gateway): runs the
# bundled Node.js on the bundled package. It follows its own symlinks (~/.local/bin/sgw points
# here) without readlink -f, which older macOS lacks, and passes the name it was called by on
# in SYNACL_GATEWAY_ARGV0, so help text can say "sgw" when that is what the user typed.
set -e
self=$0
while [ -h "$self" ]; do
  link=$(readlink "$self")
  case $link in
    /*) self=$link ;;
    *) self=$(dirname "$self")/$link ;;
  esac
done
root=$(CDPATH='' cd "$(dirname "$self")/.." && pwd -P)
SYNACL_GATEWAY_ARGV0=$(basename "$0")
export SYNACL_GATEWAY_ARGV0
exec "$root/bin/node" "$root/lib/bin/synacl-gateway.js" "$@"

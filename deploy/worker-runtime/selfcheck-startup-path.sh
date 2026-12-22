#!/bin/sh
# Build-time self-check for the worker-runtime image (Dockerfile, the RUN right after the
# search-tools one; STATUS leftover 1159). It runs this image's own entrypoint.sh, as the image's
# user and with the image's environment, on a workspace that holds files named like the programs a
# start uses, and fails the build unless only the image's own programs ran — and unless those belong
# to root (at run time the root filesystem is read-only as well).
#
# Why here as well as in packages/platform-extension/src/runtime-whitelist.test.ts: that test runs
# the script on a CI runner with a stand-in for the image's directories. What it cannot see is the
# image itself — the Dockerfile's `ENV PATH`, and that `node` and `pi` are where entrypoint.sh
# names them. A path that is wrong there would stop every agent container from starting.
#
# `--version` makes pi print its version and exit, so nothing here needs a kernel or a network.
# NEXTTIME_MODE is unset, so the container self-check (which needs both) does not run.
#
# Usage: sh selfcheck-startup-path.sh   (inside the image only: it writes to /workspace)

set -eu

BIN_DIR=/workspace/.local/bin
RAN=/tmp/startup-path-ran
TOOL=nexttime-selfcheck-tool

fail() {
	echo "worker-runtime self-check: $1" >&2
	exit 1
}

if [ -e /workspace/.local ] || [ -e /workspace/.pi ]; then
	fail "/workspace is not empty; run this only while the image is built"
fi
trap 'rm -rf /workspace/.local /workspace/.pi /tmp/pi-agent "$RAN"' EXIT

mkdir -p "$BIN_DIR"
names="pi node env sh curl mkdir rm cp ln cat grep cut tr sed date sleep find wc"
for name in $names "$TOOL"; do
	printf '#!/bin/sh\necho %s >>%s\n' "$name" "$RAN" >"$BIN_DIR/$name"
done
/bin/chmod 755 "$BIN_DIR"/*

# What a start runs belongs to root, not to the user the agent's own commands run as.
writable=$(find /opt /usr /bin /sbin /lib -writable ! -type l 2>/dev/null | head -n 3 | tr '\n' ' ')
[ -z "$writable" ] || fail "the image's own user can write to: $writable"

# The image's environment (`docker exec`): the image's programs first, the workspace's still found.
for name in $names; do
	case "$(command -v "$name")" in
	"$BIN_DIR"/*) fail "ENV PATH finds $name in the workspace before the image's own" ;;
	esac
done
[ "$(command -v "$TOOL")" = "$BIN_DIR/$TOOL" ] || fail "ENV PATH does not find a tool installed in the workspace"

# A real start.
expected=$(/usr/local/bin/node -p "require('/opt/pi/node_modules/@earendil-works/pi-coding-agent/package.json').version")
output=$(/opt/nexttime/entrypoint.sh --version) || fail "entrypoint.sh did not start pi"
started=$(printf '%s\n' "$output" | tail -n 1)
[ "$started" = "$expected" ] || fail "entrypoint.sh started '$started', expected pi $expected"
[ ! -e "$RAN" ] || fail "a start ran programs from the workspace: $(tr '\n' ' ' <"$RAN")"
echo "worker-runtime self-check: a start runs only the image's own programs"

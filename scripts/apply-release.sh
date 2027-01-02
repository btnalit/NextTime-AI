#!/bin/sh
# apply-release.sh — apply one release tag on the host (S9 D2, docs/development-tasks.md §5g).
# POSIX sh, run ON THE HOST from the checkout root. Host differences come only from ./.env.
# This is the procedure every host apply since v0.20.0 has followed (it lived as an unversioned
# /tmp/nt-apply.sh until S9); docs/runbooks/release.md §3 points here.
#
# Usage:
#   sh scripts/apply-release.sh --pull vX.Y.Z    # published, signature-verified images
#                                                # (scripts/pull-images.sh) — the host's mode;
#                                                # needs a finished --prefetch (below) unless
#                                                # --allow-long-pull is given
#   sh scripts/apply-release.sh vX.Y.Z           # images built from source (scripts/build-images.sh)
#                                                # — staging's unpublished commits, or an explicit
#                                                # operator choice; never chosen automatically
#   sh scripts/apply-release.sh --prefetch vX.Y.Z  # ahead of the maintenance window: fetch the tag,
#                                                # pull and verify its images, nothing else (below)
#
# Prefetch (legacy 137 — pulling eleven images took ~53 min on the host's egress during the
# v0.43.0 window): runs the TAG's own scripts/pull-images.sh --prefetch, which pulls and verifies
# the published images plus the third-party and fixture base images the apply needs, without
# retagging anything. The checkout, the running stack and the database are not touched, so it is
# safe any time before the window and can be re-run. The later `--pull` apply then finds every
# image present and only re-verifies it. Logs to ${NEXTTIME_DATA}/drills/prefetch-<tag>-<ts>.log;
# last line "RESULT ok" or "RESULT failed-at=<step>".
#
# Network (legacy 137; maintainer 2026-10-09: the host's slow, lossy egress is permanent): a --pull
# apply builds nothing from source — a failed pull or signature check stops it before anything is
# touched ("FAIL images"), it never falls back to a build, so what is accepted is always the signed
# release. Every network step is bounded: pulls and verifications retry inside pull-images.sh with a
# per-attempt timeout, `git fetch` is time-limited and tolerated when the tag is already here.
# A --pull apply first checks, without network, that every image is already on the host (the TAG's
# pull-images.sh --present); if not, it stops before touching anything ("FAIL not-prefetched"):
# pulling inside the window can take hours per image on this egress. `--pull --allow-long-pull`
# proceeds anyway, with a WARNING line in the log.
#
# Long-running (build + four acceptance suites ≈ 20–40 min). Over ssh, run it as a background job
# and follow the log; every step prints one "STEP <name> …" line, a fatal one prints "FAIL <name>"
# and exits non-zero, and the last line is "RESULT ok", "RESULT acceptance-failures=<n>" or
# "RESULT degraded=<step>[,<step>…]" (both when both apply: "RESULT acceptance-failures=<n>
# degraded=…"). Degraded: the release is applied and running, but a step whose failure is not fatal
# left something undone the operator has to finish — each such step prints what to run again.
# Only "RESULT ok" means nothing is left to do.
#
# Order and stop rules:
#   1. backup freshness (report only — checked before this run's own dump can make it look fresh)
#   2. pre-upgrade dump into ${NEXTTIME_DATA}/backups/pre-upgrade/ (never backups/db/, whose
#      retention would delete the real nightly dumps — STATUS leftover 92)        FAIL → stop
#   3. checkout the tag                                                           FAIL → stop
#      then derive the internal-plane credentials with the tag's own
#      scripts/derive-internal-tokens.sh (R-03; secrets/internal-*-to-*.token only — the
#      release's compose file mounts them, and compose refuses a missing secret file)
#                                                                                 FAIL → stop
#   4. images: pull (--pull) or build                                             FAIL → stop
#   5. migrations: dry-run listing, then the real apply (the kernel never migrates at startup)
#                                                                                 FAIL → stop
#      Steps 2–5 stopping leaves the running stack untouched by the new release. A stop in 3–5
#      also switches the checkout back to the ref it was on before step 3 (recorded as
#      "STEP checkout-from"), so the checkout keeps matching the running stack; a stop in 5 first
#      lists the migrations that did commit (each file is its own transaction) — R-71.
#   6. docker compose up -d                                                       FAIL → stop
#      (the checkout stays on $TAG here: some containers may already run the new release; decide
#      the rollback by hand — release.md §5 — the log names the previous ref); then recreate any
#      always-on service whose single-file bind mount from the checkout no longer matches it
#      (MOUNT_REFRESH below)
#   7. acceptance S3 → S1 → S2 → S4 (failures are counted and reported, not fatal: the stack is
#      already on the new release; read the per-suite logs and decide whether to roll back —
#      release.md §5); then no acceptance fixture may be left running, caddy's logs must carry
#      no credential (scripts/check-caddy-log-redaction.sh, legacy 236), and the docker socket
#      proxies must run under this release's rules (scripts/check-docker-proxies.sh, legacy 1164)
#   8. BACKUP_NOW on the new release; keep the newest 3 pre-upgrade dumps (maintainer
#      2026-10-01) — reached only after 2–6 succeeded, so a failed apply never prunes a rollback
#      point; keep this project's images of the newest 2 releases (scripts/prune-images.sh);
#      purge expired ephemeral workspaces (acceptance / probe / demo leftovers); compact
#      Observations older than 30 days (leftover 103) and scrub raw secrets (legacy 183–187) —
#      both only when BACKUP_NOW succeeded, since its dump is the recovery point; never fatal, but a
#      failed BACKUP_NOW, compaction or scrub (or a skipped scrub) makes the RESULT "degraded"
#
# "Degraded" also covers the data-directory steps before the dump whose failure breaks a service
# later (backups/last-success, config/update-feed, config/egress-sources.json), a stale mount that
# could not be refreshed (step 6), an acceptance fixture still running and a failed caddy log or
# docker proxy check (step 7) — each prints a WARNING and the command to fix it. Not fatal and not
# "degraded", by design: backup freshness (step 1, reported before this run's own dump), a failed
# `git fetch` when the tag is already here, the migration dry-run listing (the real apply is
# checked), the BuildKit frontend pre-pull (acceptance shows its effect), and the housekeeping in
# step 8 — pre-upgrade dump retention, image retention, expired workspaces — whose failure only
# leaves extra files, images or workspaces behind for the next apply. Exit status: 1 for "RESULT
# failed-at=…", else 0 — so exit 0 is not success: read the RESULT line.
set -u

# Step 3 checks out another tag, which can rewrite this very file while sh is still reading it.
# Run from a private copy instead (same self-copy drill-upgrade.sh does).
if [ "${APPLY_RELEASE_SELF_COPY:-}" != 1 ]; then
  self_copy=$(mktemp /tmp/apply-release.XXXXXX) || exit 1
  cp "$0" "$self_copy" || exit 1
  APPLY_RELEASE_SELF_COPY=1 exec sh "$self_copy" "$@"
fi
# Remove only the private copy — never the tracked script, even if someone exports the flag.
case "$0" in /tmp/apply-release.*) trap 'rm -f "$0"' EXIT ;; esac

pull=0
prefetch=0
allow_long_pull=0
while [ "$#" -gt 1 ]; do
  case "$1" in
    --pull) pull=1 ;;
    --prefetch) prefetch=1 ;;
    --allow-long-pull) allow_long_pull=1 ;;
    *) break ;;
  esac
  shift
done
usage="usage: sh scripts/apply-release.sh [--pull [--allow-long-pull] | --prefetch] vX.Y.Z"
[ "$#" -eq 1 ] || { echo "$usage" >&2; exit 2; }
[ $((pull + prefetch)) -le 1 ] && { [ "$allow_long_pull" -eq 0 ] || [ "$pull" -eq 1 ]; } || { echo "$usage" >&2; exit 2; }
TAG=$1
case "$TAG" in v[0-9]*.[0-9]*.[0-9]*) ;; *) echo "apply-release: tag must look like vX.Y.Z, got '$TAG'" >&2; exit 2 ;; esac
[ -f docker-compose.yml ] && [ -f .env ] || { echo "apply-release: run from the checkout root (docker-compose.yml / .env not found)" >&2; exit 2; }

D=$(sed -n 's/^NEXTTIME_DATA=//p' .env | tail -n 1)
[ -n "$D" ] && [ -d "$D" ] || { echo "apply-release: NEXTTIME_DATA in .env is unset or not a directory" >&2; exit 2; }
export NEXTTIME_DATA="$D"
TS=$(date -u +%Y%m%dT%H%M%SZ)
START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
LOG_DIR=${APPLY_LOG_DIR:-$D/drills}
mkdir -p "$LOG_DIR"
if [ "$prefetch" -eq 1 ]; then LOG="$LOG_DIR/prefetch-$TAG-$TS.log"; else LOG="$LOG_DIR/apply-$TAG-$TS.log"; fi
echo "apply-release: logging to $LOG"
exec >"$LOG" 2>&1
echo "STEP start $TAG $TS pull=$pull prefetch=$prefetch allow-long-pull=$allow_long_pull"

fail() { echo "FAIL $1"; echo "RESULT failed-at=$1"; exit 1; }
# A non-fatal step that left something undone: named on the RESULT line (see the header).
degraded=
degrade() { degraded="${degraded:+$degraded,}$1"; }

# Prefetch only: the tag's own pull-images.sh, taken with `git show` like this script itself (the
# checkout stays on the running release), then stop.
if [ "$prefetch" -eq 1 ]; then
  timeout 300 git fetch -q origin --tags || echo "STEP fetch WARNING git fetch failed — using the tags already in this checkout"
  git rev-parse -q --verify "refs/tags/$TAG^{commit}" >/dev/null || fail fetch
  pull_script=$(mktemp /tmp/pull-images-prefetch.XXXXXX) || fail prefetch
  git show "$TAG:scripts/pull-images.sh" >"$pull_script" 2>/dev/null && grep -q -- '--prefetch' "$pull_script" ||
    { rm -f "$pull_script"; echo "STEP prefetch $TAG's scripts/pull-images.sh has no --prefetch"; fail prefetch; }
  # Exit status from the script itself, not from a pipe into sed (same as step 4 below).
  sh "$pull_script" --prefetch "$TAG" >"$LOG_DIR/prefetch-$TAG-$TS-pull.log" 2>&1 </dev/null
  rc=$?
  sed 's/^/STEP prefetch /' "$LOG_DIR/prefetch-$TAG-$TS-pull.log"
  rm -f "$pull_script"
  [ "$rc" -eq 0 ] || fail prefetch
  echo "RESULT ok"
  exit 0
fi

# --pull: were the images prefetched? Asked of the TAG's own pull-images.sh, locally, before the
# dump, the checkout or anything else — so a refusal changes nothing on the host.
if [ "$pull" -eq 1 ]; then
  present_out="the tag is not in this checkout yet"
  present_rc=1
  if git rev-parse -q --verify "refs/tags/$TAG^{commit}" >/dev/null; then
    present_script=$(mktemp /tmp/pull-images-present.XXXXXX) || fail not-prefetched
    if git show "$TAG:scripts/pull-images.sh" >"$present_script" 2>/dev/null && grep -q -- '--present' "$present_script"; then
      present_out=$(sh "$present_script" --present "$TAG" 2>&1 </dev/null)
      present_rc=$?
    else
      present_out="$TAG's scripts/pull-images.sh cannot tell (no --present)"
    fi
    rm -f "$present_script"
  fi
  if [ "$present_rc" -eq 0 ]; then
    echo "STEP prefetch-check ok — $(printf '%s' "$present_out" | tail -n 1)"
  elif [ "$allow_long_pull" -eq 1 ]; then
    echo "STEP prefetch-check WARNING not prefetched ($(printf '%s' "$present_out" | tail -n 1)) — --allow-long-pull given, pulling inside the window"
  else
    echo "STEP prefetch-check not prefetched: $(printf '%s' "$present_out" | tail -n 1)"
    echo "STEP prefetch-check run first, outside the window, the tag's own copy of apply-release.sh (release.md §3): git show $TAG:scripts/apply-release.sh > /tmp/apply-release-$TAG.sh && sh /tmp/apply-release-$TAG.sh --prefetch $TAG — then this --pull apply"
    echo "STEP prefetch-check or accept a pull of up to hours per image inside the window: --pull --allow-long-pull $TAG"
    fail not-prefetched
  fi
fi

# R-71: a stop between checkout and `up` puts the checkout back where it was, so the next
# `docker compose …` on this host does not run the new release's compose file against the old
# stack. The running containers were never touched; only the working tree moves back.
PREV_REF=
PREV_SHA=
restore_checkout() {
  [ -n "$PREV_SHA" ] || return 0
  if git checkout -q "$PREV_REF" 2>/dev/null; then
    echo "STEP checkout restored to $(git describe --tags --always HEAD 2>/dev/null) ($PREV_REF) — the running stack was not touched by $TAG"
  else
    echo "STEP checkout NOT restored — run: git checkout $PREV_REF   (was $PREV_SHA)"
  fi
}
fail_before_up() { restore_checkout; fail "$1"; }

# Applied migrations as module/version lines (the runner's own table; empty when unreadable).
applied_migrations() {
  docker compose exec -T postgres sh -c \
    'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "select module || chr(47) || version from schema_migrations order by 1"' \
    </dev/null 2>/dev/null | sort
}

# 1. backup freshness — report only
if [ -f scripts/check-backup-freshness.sh ]; then
  sh scripts/check-backup-freshness.sh 2>&1 | sed 's/^/STEP backup-freshness /'
fi

# 2. pre-upgrade dump — named after the version it actually captures (the checkout is still on
#    the running release here; step 3 moves it). A re-run after a failure past checkout finds the
#    checkout already on $TAG: that dump is NOT a pre-$TAG rollback point, so it is named
#    `nexttime-rerun-…` and kept out of the `nexttime-pre-*` set (and its retention), where it
#    would otherwise push the genuine pre-upgrade dump out (2026-10-02 review L9-7).
mkdir -p "$D/backups/pre-upgrade"
# D-28: the kernel bind-mounts backups/last-success (one file, read-only). Every `docker compose
# run/up` of the kernel below would make Docker create a DIRECTORY there if the file were missing,
# which would stop backup.sh from ever writing the marker again — so make sure it exists first
# (an empty marker reads as "unknown" until the next backup). Same rule as host-env-init.sh.
if [ -d "$D/backups/last-success" ]; then
  rmdir "$D/backups/last-success" 2>/dev/null &&
    echo "STEP backup-marker removed an empty directory in place of backups/last-success" ||
    { echo "STEP backup-marker WARNING backups/last-success is a non-empty directory — no backup can record its success until it is moved aside: mv $D/backups/last-success $D/backups/last-success.moved-$TS && : >$D/backups/last-success && chmod 644 $D/backups/last-success"; degrade backup-marker; }
fi
if [ ! -e "$D/backups/last-success" ]; then
  : >"$D/backups/last-success" && chmod 644 "$D/backups/last-success" &&
    echo "STEP backup-marker created an empty backups/last-success (0644)" ||
    { echo "STEP backup-marker WARNING could not create backups/last-success — Docker will mount a directory there and the nightly backup can no longer record success; create it: : >$D/backups/last-success && chmod 644 $D/backups/last-success"; degrade backup-marker; }
fi
# S10 U1: the update-feed service (uid 10002) writes into config/update-feed/. Docker creates a
# missing bind source root-owned, after which the service can never write, so the owner is set on
# every apply, not only when the directory is new: an earlier `up` that beat this step heals here.
# Same rule as host-env-init.sh.
mkdir -p "$D/config/update-feed" && chown 10002:10002 "$D/config/update-feed" &&
  chmod 755 "$D/config/update-feed" &&
  echo "STEP update-feed-dir config/update-feed is 10002:10002 0755" ||
  { echo "STEP update-feed-dir WARNING could not set config/update-feed to 10002:10002 0755 — the update-feed service cannot write the update notice; fix: mkdir -p $D/config/update-feed && chown 10002:10002 $D/config/update-feed && chmod 755 $D/config/update-feed"; degrade update-feed-dir; }
# S11 AA5d: the extra packs directory (EXTRA_PACKS_DIR=/data/config/packs, under the kernel's
# read-only config/ mount). A host set up before AA5d has none; the kernel reads a missing one as no
# extra packs, and creating it here lets the runbook's steps (operations.md §14.10) start with `cd`.
# Root-owned, as host-env-init.sh makes it: nothing in a container writes it.
mkdir -p "$D/config/packs" && chmod 755 "$D/config/packs" &&
  echo "STEP extra-packs-dir config/packs is there (0755)" ||
  { echo "STEP extra-packs-dir WARNING could not create config/packs — create it before adding a pack: mkdir -p $D/config/packs && chmod 755 $D/config/packs"; degrade extra-packs-dir; }
# worker-supervisor (uid 10001) rewrites config/egress-sources.json in place on every spawn / stop;
# a root-owned file makes every write fail, and egress-proxy then refuses those containers'
# traffic as unknown sources. Older hosts have it root-owned (host-env-init.sh only set the owner
# from v0.43.0), so the owner is set on every apply. A missing file is created as an empty map:
# Docker would otherwise create a directory at the bind source — and one an earlier `up` already
# created is removed first (same as backups/last-success above); a non-empty one stops the apply,
# since chown on it would "succeed" while every egress registration still failed.
# Same rule as host-env-init.sh.
if [ -d "$D/config/egress-sources.json" ]; then
  rmdir "$D/config/egress-sources.json" 2>/dev/null &&
    echo "STEP egress-sources removed an empty directory in place of config/egress-sources.json" ||
    { echo "STEP egress-sources config/egress-sources.json is a non-empty directory — move it aside by hand"; fail egress-sources; }
fi
if [ ! -e "$D/config/egress-sources.json" ]; then
  echo "{}" >"$D/config/egress-sources.json"
fi
chown 10001:10001 "$D/config/egress-sources.json" && chmod 644 "$D/config/egress-sources.json" &&
  echo "STEP egress-sources config/egress-sources.json is 10001:10001 0644" ||
  { echo "STEP egress-sources WARNING could not set config/egress-sources.json to 10001:10001 0644 — worker egress will be refused as unknown-source; fix: chown 10001:10001 $D/config/egress-sources.json && chmod 644 $D/config/egress-sources.json"; degrade egress-sources; }
FROM=$(git describe --tags --always HEAD 2>/dev/null || echo unknown)
if [ "$FROM" = "$TAG" ]; then
  echo "STEP dump WARNING checkout already on $TAG (re-run) — this dump is not a pre-$TAG rollback point"
  DUMP="$D/backups/pre-upgrade/nexttime-rerun-$TAG-$TS.dump"
else
  DUMP="$D/backups/pre-upgrade/nexttime-pre-$TAG-from-$FROM-$TS.dump"
fi
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' >"$DUMP" </dev/null || fail dump
echo "STEP dump $(stat -c %s "$DUMP") bytes $(docker compose exec -T postgres pg_restore --list <"$DUMP" | wc -l) toc"

# 3. checkout — later steps deliberately run the *new* tag's helper scripts (build-images,
#    pull-images, accept_s*): the release being applied owns its own build and acceptance
PREV_SHA=$(git rev-parse HEAD)
PREV_REF=$(git symbolic-ref -q --short HEAD || echo "$PREV_SHA")
echo "STEP checkout-from $PREV_REF ($(git describe --tags --always HEAD 2>/dev/null || echo "$PREV_SHA"))"
# A failed fetch is not fatal when the tag is already here (a prefetch fetched it): the host's
# egress drops connections, and the tag is all this step needs from GitHub.
if ! timeout 300 git fetch -q origin --tags; then
  git rev-parse -q --verify "refs/tags/$TAG^{commit}" >/dev/null || fail_before_up checkout
  echo "STEP checkout WARNING git fetch failed — $TAG is already in this checkout, using it"
fi
git checkout -q "$TAG" || fail_before_up checkout
KERNEL_VERSION="$(git describe --tags --abbrev=0) ($(git rev-parse --short HEAD))"
export KERNEL_VERSION
echo "STEP checkout $(git rev-parse --short HEAD) KV=$KERNEL_VERSION"

# 3b. internal-plane credentials (R-03) — before anything below creates a container: compose
#     refuses to start one whose declared secret file is missing (the migration's `run` included).
#     Idempotent; touches only secrets/internal-*-to-*.token, never the root or any other file.
#     A tag that predates per-service credentials has no such script and needs none.
if [ -f scripts/derive-internal-tokens.sh ]; then
  sh scripts/derive-internal-tokens.sh </dev/null || fail_before_up secrets
  echo "STEP secrets ok"
fi

# 4. images
images_from=build
if [ "$pull" -eq 1 ]; then
  # Exit status from the script itself, not from a pipe into sed (that masked a failed pull as
  # success on 2026-10-02 — no fallback build ran).
  pull_rc=1
  if [ -f scripts/pull-images.sh ]; then
    sh scripts/pull-images.sh "$TAG" >"$LOG_DIR/apply-$TAG-$TS-pull.log" 2>&1
    pull_rc=$?
    sed 's/^/STEP pull /' "$LOG_DIR/apply-$TAG-$TS-pull.log"
  fi
  if [ "$pull_rc" -eq 0 ]; then
    images_from=pull
  else
    # No fallback to a source build (legacy 137): it needs the npm / apt / Docker Hub egress this
    # host does not reliably have, and it would accept unsigned host-built code instead of the
    # release. Re-run the prefetch (idempotent) and the apply; a deliberate source build is the
    # no-flag mode.
    echo "STEP pull failed (rc=$pull_rc) — not falling back to a source build; see $LOG_DIR/apply-$TAG-$TS-pull.log, re-run the tag's own apply-release.sh --prefetch $TAG (release.md §3), then this apply"
    fail_before_up images
  fi
fi
if [ "$images_from" = build ]; then
  sh scripts/build-images.sh || fail_before_up build
fi
echo "STEP images from=$images_from kernel=$(docker image inspect nexttime-ai-kernel --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^KERNEL_VERSION=//p')"
echo "STEP runtime-image $(docker image inspect nexttime-ai-worker-runtime --format '{{.Id}} pi={{index .Config.Labels "ai.nexttime.pi-version"}} ext={{index .Config.Labels "ai.nexttime.platform-extension-version"}} from={{index .Config.Labels "ai.nexttime.built-from"}}')"
echo "STEP runtime-pi $(docker run --rm --entrypoint pi nexttime-ai-worker-runtime --version 2>&1 | tail -n 1)"

# 5. migrations
echo "STEP migrate-dry-run"
docker compose run --rm --no-deps -T kernel node dist/cli/migrate.js --dry-run </dev/null
migs_before="$LOG_DIR/apply-$TAG-$TS-migrations-before.txt"
applied_migrations >"$migs_before"
if ! docker compose run --rm --no-deps -T kernel node dist/cli/migrate.js </dev/null; then
  # Each migration file is one transaction: everything listed here is committed, the failing file
  # is not. The pre-upgrade dump from step 2 is the rollback point for these rows (release.md §5 /
  # §6); the previous release keeps running on them only where §6 says the migration is reversible.
  applied_migrations | comm -13 "$migs_before" - | sed 's/^/STEP migrate committed /'
  echo "STEP migrate rollback point: $DUMP"
  fail_before_up migrate
fi
echo "STEP migrate ok"

# 6. up
if [ "$images_from" = pull ]; then
  docker compose up -d --no-build </dev/null || fail up
else
  docker compose up -d </dev/null || fail up
fi
# 6b. A single-file bind mount keeps the inode the container started with: once `git checkout`
#     replaced the file, the container still reads the old one, and `up -d` recreates a service only
#     when its definition or image changed — caddy kept the old Caddyfile (legacy 236), and the
#     digest-pinned backup / update-feed / docker-socket-proxy* services keep their old files for
#     good. So every always-on service with such a mount is compared with the checkout and recreated
#     when it differs. scripts/validate-compose.mjs fails when docker-compose.yml gains a mount not
#     listed here. Entries: <service>:<file in the checkout>:<path in the container>.
MOUNT_REFRESH="caddy:deploy/caddy/Caddyfile:/etc/caddy/Caddyfile backup:deploy/backup/backup.sh:/backup.sh update-feed:deploy/update-feed/update-feed.sh:/update-feed.sh docker-socket-proxy:deploy/docker-proxy-runtime/haproxy.cfg.template:/usr/local/etc/haproxy/haproxy.cfg.template docker-socket-proxy-images:deploy/docker-proxy-images/haproxy.cfg.template:/usr/local/etc/haproxy/haproxy.cfg.template docker-socket-proxy-gate:deploy/docker-proxy-gate/haproxy.cfg.template:/usr/local/etc/haproxy/haproxy.cfg.template docker-socket-proxy-collector:deploy/docker-proxy-collector/haproxy.cfg.template:/usr/local/etc/haproxy/haproxy.cfg.template"
# The service is already up here, so a failure degrades the apply instead of failing it.
if mounted=$(mktemp /tmp/apply-release-mount.XXXXXX); then
  for m in $MOUNT_REFRESH; do
    svc=${m%%:*}
    rest=${m#*:}
    src=${rest%%:*}
    dst=${rest#*:}
    [ -f "$src" ] || continue
    # Two reasons to recreate, logged apart: the content differs, or it could not be read at all.
    if docker compose exec -T "$svc" cat "$dst" </dev/null >"$mounted" 2>/dev/null; then
      cmp -s "$mounted" "$src" && continue
      why="its $dst differs from this checkout's $src"
    else
      why="could not read its $dst (exec failed: not running, restarting, or no cat) — recreated to be sure"
    fi
    if docker compose up -d --no-deps --no-build --force-recreate "$svc" </dev/null; then
      echo "STEP mount-refresh $svc recreated — $why"
    else
      echo "STEP mount-refresh WARNING could not recreate $svc ($why) — it may still read an old $src; run: docker compose up -d --no-deps --no-build --force-recreate $svc"
      degrade mount-refresh
    fi
  done
  rm -f "$mounted"
else
  echo "STEP mount-refresh WARNING could not create a temp file to compare the mounts — recreate them by hand: docker compose up -d --no-deps --no-build --force-recreate caddy backup update-feed docker-socket-proxy docker-socket-proxy-images docker-socket-proxy-gate docker-socket-proxy-collector"
  degrade mount-refresh
fi
sleep 30
echo "STEP up"
docker compose ps --format '{{.Service}} {{.Status}}'

# 7. acceptance — the S2 fixtures build with the BuildKit frontend their `# syntax=` line names (this
#    tag's own, read from the checkout); pre-pull it with retries unless it is already here (a
#    prefetch, an earlier apply)
for fe in $(sed -n '1s/^# syntax=//p' deploy/accept-s2/*/Dockerfile deploy/fake-llm/Dockerfile | sort -u); do
  docker image inspect "$fe" >/dev/null 2>&1 ||
    for i in 1 2 3; do timeout 600 docker pull -q "$fe" >/dev/null 2>&1 && break; sleep 10; done
done
# A --pull apply accepts only the published images it just verified: the acceptance image checks
# (lib/accept-common.sh release_image_check) then refuse an unlabelled image as well.
if [ "$images_from" = pull ]; then export ACCEPT_REQUIRE_RELEASE_IMAGES=1; fi
failures=0
for s in 3 1 2 4; do
  [ -f "scripts/accept_s$s.sh" ] || { echo "STEP S$s skipped (not in this tag)"; continue; }
  slog="$LOG_DIR/apply-$TAG-$TS-s$s.log"
  sh "scripts/accept_s$s.sh" >"$slog" 2>&1 </dev/null
  rc=$?
  nfail=$(grep -c '^FAIL' "$slog")
  echo "STEP S$s exit=$rc pass=$(grep -c '^PASS' "$slog") fail=$nfail log=$slog"
  grep -E '^FAIL|^S4 (gate|NOTE|OK|FAIL)|^NOTE (goal-disruptive|admin-agent)' "$slog" | sort -u | head -n 8
  if [ "$rc" -ne 0 ] || [ "$nfail" -gt 0 ]; then failures=$((failures + 1)); fi
done
docker compose --profile test stop fake-llm >/dev/null 2>&1 ||
  echo "STEP fake-llm WARNING could not stop it (the fixture check below says whether it still runs)"

# 7b. No acceptance fixture may outlive the apply: they are unauthenticated test endpoints (fake-llm,
#     an sshd, an OpenAPI and an MCP server, two test gates) on the control network, and a suite
#     that failed or aborted part-way — or accept_s2.sh's cleanup, which only warns when `rm -sf`
#     fails — leaves them up. Fixtures are the services these profiles add to the default set —
#     never a service the default set (or a COMPOSE_PROFILES the host may set; the --profile flags
#     override it) already has, so the printed `rm -sf` can never name a real service. The
#     build-only profile (an image, never a running service) is not one. The docker gate's restart
#     target runs in a compose project of its own (legacy 1153, scripts/lib/restart-target.sh):
#     whatever runs in that one is a fixture.
FIXTURE_PROFILES="--profile test --profile accept-s2 --profile accept-s3"
FIXTURE_PROJECT=nexttime-accept-target
# shellcheck disable=SC2086 # FIXTURE_PROFILES is a list of flags on purpose
if base=$(docker compose config --services </dev/null 2>/dev/null) && [ -n "$base" ] &&
  all=$(docker compose $FIXTURE_PROFILES config --services </dev/null 2>/dev/null) &&
  running=$(docker compose $FIXTURE_PROFILES ps --status running --services </dev/null 2>/dev/null) &&
  target=$(docker compose -p "$FIXTURE_PROJECT" $FIXTURE_PROFILES ps --status running --services </dev/null 2>/dev/null); then
  fixtures=$(printf '%s\n' "$all" | grep -vxF "$base")
  left=
  [ -z "$fixtures" ] || left=$(printf '%s\n' "$running" | grep -xF "$fixtures" | tr '\n' ' ' | sed 's/ $//')
  target=$(printf '%s\n' "$target" | tr '\n' ' ' | sed 's/ $//')
  if [ -n "$left$target" ]; then
    [ -z "$left" ] || echo "STEP acceptance-fixtures WARNING still running: $left — remove them: docker compose $FIXTURE_PROFILES rm -sf $left"
    [ -z "$target" ] || echo "STEP acceptance-fixtures WARNING still running: $target — remove it: docker compose -p $FIXTURE_PROJECT $FIXTURE_PROFILES rm -sf $target"
    degrade acceptance-fixtures
  else
    echo "STEP acceptance-fixtures none left running"
  fi
else
  echo "STEP acceptance-fixtures WARNING could not list them — check by hand: docker compose $FIXTURE_PROFILES ps"
  degrade acceptance-fixtures
fi

# 7c. caddy's logs carry no credential (legacy 236): synthetic probes through the real entrypoint,
#     then a count over caddy's log lines since this apply started — which include the acceptance
#     suites' own API-key traffic. Read-only apart from the probes (401 / 404 answers).
if [ -f scripts/check-caddy-log-redaction.sh ]; then
  bind=$(sed -n 's/^KERNEL_BIND_ADDR=//p' .env | tail -n 1)
  # An IPv6 literal goes in brackets in a URL.
  case "$bind" in \[*) ;; *:*) bind="[$bind]" ;; esac
  if [ -z "$bind" ]; then
    echo "STEP caddy-log-redaction WARNING KERNEL_BIND_ADDR is not set in .env — could not check"
    degrade caddy-log-redaction
  else
    LOGS_SINCE="$START" sh scripts/check-caddy-log-redaction.sh "https://$bind:8443" </dev/null >"$LOG_DIR/apply-$TAG-$TS-caddy-log.log" 2>&1
    caddy_rc=$?
    sed 's/^/STEP caddy-log-redaction /' "$LOG_DIR/apply-$TAG-$TS-caddy-log.log"
    if [ "$caddy_rc" -ne 0 ]; then
      echo "STEP caddy-log-redaction WARNING caddy may be reading an old Caddyfile — recreate it and check again: docker compose up -d --no-deps --no-build --force-recreate caddy && sh scripts/check-caddy-log-redaction.sh https://$bind:8443"
      degrade caddy-log-redaction
    fi
  fi
fi

# 7d. The docker socket proxies run under this release's rules (legacies 1164, 1281), and refused
#     nothing since this apply started — which includes the agents the acceptance ran, what S2 had the
#     docker gate do and the collector's runs in S3.
#     Read-only.
if [ -f scripts/check-docker-proxies.sh ]; then
  LOGS_SINCE="$START" sh scripts/check-docker-proxies.sh </dev/null >"$LOG_DIR/apply-$TAG-$TS-docker-proxies.log" 2>&1
  proxies_rc=$?
  sed 's/^/STEP docker-proxies /' "$LOG_DIR/apply-$TAG-$TS-docker-proxies.log"
  if [ "$proxies_rc" -ne 0 ]; then
    echo "STEP docker-proxies WARNING a docker socket proxy may be running under other rules than this release's, or refuses a request its service makes — recreate them (this ends the agent turns that are running) and check again: docker compose up -d --no-deps --no-build --force-recreate --wait docker-socket-proxy docker-socket-proxy-images docker-socket-proxy-gate docker-socket-proxy-collector && sh scripts/check-docker-proxies.sh"
    degrade docker-proxies
  fi
fi

# 8. backup on the new release, pre-upgrade retention, expired workspaces, observation compaction,
#    raw-secret scrub
docker compose run --rm -e BACKUP_NOW=1 backup </dev/null >/dev/null 2>&1
backup_rc=$?
echo "STEP backup-now exit=$backup_rc last=$(sed -n 's/^db_dump=//p' "$D/backups/last-success" 2>/dev/null)"
if [ "$backup_rc" -ne 0 ]; then
  degrade backup-now
  echo "STEP backup-now no recovery point on $TAG yet — run it again from the checkout root: docker compose run --rm -e BACKUP_NOW=1 backup   (the compaction and the scrub below are skipped without it)"
fi
ls -t "$D/backups/pre-upgrade"/nexttime-pre-*.dump 2>/dev/null | tail -n +4 | xargs -r rm -f --
ls -t "$D/backups/pre-upgrade"/nexttime-rerun-*.dump 2>/dev/null | tail -n +2 | xargs -r rm -f --
echo "STEP pre-upgrade-retention kept $(ls "$D/backups/pre-upgrade"/nexttime-pre-*.dump 2>/dev/null | wc -l)"
# Image retention: this project's images of the newest two releases, anything a container uses and
# the runtime-image rollback target stay; older release tags go (scripts/prune-images.sh).
if [ -f scripts/prune-images.sh ]; then
  sh scripts/prune-images.sh --keep 2 --yes </dev/null 2>&1 | grep -E '^prune-images:|could not' | sed 's/^/STEP images-retention /'
fi
if [ -f scripts/delete-workspaces-matching.sh ]; then
  sh scripts/delete-workspaces-matching.sh --expired --yes </dev/null 2>&1 | tail -n 3 | sed 's/^/STEP expired-workspaces /'
fi
# Observation retention (STATUS leftover 103): delete redundant ingest Observations older than 30
# days — never one a Fact references, a Source's newest, the last of its (activity, source) pair,
# or one carrying a payload (packages/kernel/src/application/platform/compact-observations.ts).
# Only on top of the BACKUP_NOW above: that dump is the recovery point. After the expired-workspace
# purge, so it does not compact rows about to be purged. Failures are logged, never fatal.
if [ -f packages/kernel/src/cli/compact-observations.ts ]; then
  if [ "$backup_rc" -ne 0 ]; then
    echo "STEP observations-compaction skipped — backup-now failed (exit=$backup_rc), no fresh recovery point; the next apply runs it"
  else
    clog="$LOG_DIR/apply-$TAG-$TS-compaction.log"
    docker compose run --rm --no-deps -T kernel node dist/cli/compact-observations.js --yes >"$clog" 2>&1 </dev/null
    compaction_rc=$?
    echo "STEP observations-compaction exit=$compaction_rc $(tail -n 1 "$clog") log=$clog"
    if [ "$compaction_rc" -ne 0 ]; then
      degrade observations-compaction
      echo "STEP observations-compaction run again (idempotent): docker compose run --rm --no-deps -T kernel node dist/cli/compact-observations.js --yes"
    fi
  fi
fi

# Legacy 183–187: rows stored before those fixes can still hold a credential in plain text. Rewrite
# the agent-written copies people read (a Turn's report, an agent's Decision, a tool-call record's
# result) with those values masked; count — never touch — Task inputs, connection addresses and
# audit rows (packages/kernel/src/application/platform/scrub-raw-secrets.ts); the log lists every
# counted row by id ("counted <category> <workspace>/<id>") for the operator to go through, and,
# read before anything is rewritten, every row of the database holding a platform API key still
# issued ("live-api-key <table> <row> principal …", ids only): the keys to rotate, release.md
# §3.208. Only on top of the BACKUP_NOW above: that dump is the recovery point. Idempotent. Never
# fatal, but skipped or failed it leaves raw values in place, so the RESULT is "degraded" and the
# log says how to finish it.
if [ -f packages/kernel/src/cli/scrub-raw-secrets.ts ]; then
  scrub_rerun="docker compose run --rm -e BACKUP_NOW=1 backup && docker compose run --rm --no-deps -T kernel node dist/cli/scrub-raw-secrets.js --yes"
  if [ "$backup_rc" -ne 0 ]; then
    echo "STEP raw-secret-scrub skipped — backup-now failed (exit=$backup_rc), no fresh recovery point"
    degrade raw-secret-scrub
    echo "STEP raw-secret-scrub finish it from the checkout root, backup first: $scrub_rerun"
  else
    rlog="$LOG_DIR/apply-$TAG-$TS-raw-secret-scrub.log"
    docker compose run --rm --no-deps -T kernel node dist/cli/scrub-raw-secrets.js --yes >"$rlog" 2>&1 </dev/null
    scrub_rc=$?
    echo "STEP raw-secret-scrub exit=$scrub_rc $(tail -n 1 "$rlog") log=$rlog"
    if [ "$scrub_rc" -ne 0 ]; then
      # The windows that committed are on the cli.raw_secrets_scrubbed audit row (completed:false);
      # a re-run rewrites only what is still raw.
      degrade raw-secret-scrub
      echo "STEP raw-secret-scrub failed part-way — finish it from the checkout root, backup first: $scrub_rerun"
    fi
  fi
fi

echo "STEP done"
result=ok
[ "$failures" -eq 0 ] || result="acceptance-failures=$failures"
if [ -n "$degraded" ]; then
  if [ "$result" = ok ]; then result="degraded=$degraded"; else result="$result degraded=$degraded"; fi
fi
echo "RESULT $result"

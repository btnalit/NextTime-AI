#!/bin/sh
# drill-restore.sh — S3.10 operational drill (docs/development-tasks.md §S3.10 acceptance:
# "按「从备份恢复」手册在临时环境走一遍成功"). POSIX sh, run ON THE HOST from the checkout root,
# same conventions as scripts/accept_s1.sh/accept_s2.sh (PASS/FAIL lines, an EXIT trap that cleans
# up regardless of how the script terminates).
#
# What this drills: docs/runbooks/backup-restore.md's own "恢复演练" section, automated —
# scripts/restore.sh (the documented restore procedure itself, unmodified, called exactly as that
# runbook says to call it) into a fresh, never-touched-before nexttime_restore_<ts> database
# (restore.sh's own default target — this drill never passes --target-db, so it can never come
# anywhere near the live `nexttime` database), asserts the restored database actually has tables
# (table count > 0 — proof the dump was not empty/corrupt and pg_restore actually populated
# something, not just that the command exited 0), then drops the temp database.
#
# legacy 1070: the files archive is drilled too, in the same restore.sh run (`--files`, which only
# ever extracts into a staging directory, $NEXTTIME_DATA/restore/<ts>/). The archive taken with the
# dump (files-<ts>.tgz, same <ts> as nexttime-<ts>.dump; else the newest) is compared with what came
# back: every top-level directory it holds is there, and a sample of its regular files (--sample,
# default 12, spread over the whole archive) is byte-identical (sha256 against the archive itself)
# with its mode kept. The staging copy holds key material (llm-proxy keys, caddy's CA key, gate
# stores' ciphertext), so it is removed at the end, failure included, unless --keep. It needs free
# space for one unpacked archive; --no-files skips this part.
#
# Interrupted (INT / TERM / HUP / PIPE), the drill exits once restore.sh has returned, after
# dropping this run's throwaway database and removing the staging copy, whatever step it had reached.
#
# Usage:
#   sh scripts/drill-restore.sh [--db <dump-file>] [--keep] [--no-files] [--sample <n>]
#   ssh <TARGET_HOST> 'cd <CODE_DIR> && sh scripts/drill-restore.sh' </dev/null
#
#   --db <dump-file>   restore this specific dump instead of the newest one under
#                       ${NEXTTIME_DATA}/backups/db/. Same shape scripts/restore.sh itself expects
#                       (a nexttime-<ts>.dump produced by deploy/backup/backup.sh's pg_dump -Fc).
#   --keep              skip dropping the temp database afterward — leaves it for manual
#                       inspection (`docker compose exec -T postgres psql -U nexttime -d <name>`),
#                       and the staged files too (key material: remove them when done).
#   --no-files          drill the database only (e.g. too little free space to unpack the archive).
#   --sample <n>        how many archived files to compare byte for byte (default 12).
#
# Without --db: looks for the newest ${NEXTTIME_DATA}/backups/db/nexttime-<ts>.dump (filenames are
# UTC-timestamped so lexical sort == chronological order, same convention backup.sh's own retention
# pruning already relies on); if none exists yet (a fresh host that has never run a backup), this
# drill triggers one itself (`docker compose run --rm -e BACKUP_NOW=1 backup` — docs/runbooks/
# backup-restore.md's own "手动跑一次" section) rather than failing on a precondition the operator
# would otherwise have to remember to satisfy first.
#
# Preconditions: `docker compose up -d postgres backup` (or the full stack) already running —
# scripts/restore.sh itself requires `docker compose config` to succeed from this same directory
# and the `postgres` service to be reachable via `docker compose exec`.

set -u

DB_DUMP=""
KEEP=0
FILES=1
SAMPLE=12
FILES_TGZ=""
STAGE_DIR=""
DB_DROPPED=0
while [ $# -gt 0 ]; do
  case "$1" in
    --db)
      DB_DUMP="${2:-}"
      shift 2
      ;;
    --keep)
      KEEP=1
      shift
      ;;
    --no-files)
      FILES=0
      shift
      ;;
    --sample)
      SAMPLE="${2:-}"
      shift 2
      case "$SAMPLE" in
        '' | *[!0-9]* | 0)
          echo "drill-restore: --sample takes a positive number" >&2
          exit 1
          ;;
      esac
      ;;
    *)
      echo "drill-restore: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [ ! -f "./docker-compose.yml" ]; then
  echo "drill-restore: run this from the checkout root (where docker-compose.yml lives)" >&2
  exit 1
fi
if [ ! -f "./.env" ]; then
  echo "drill-restore: ./.env not found next to docker-compose.yml — see .env.example" >&2
  exit 1
fi
if [ ! -f "./scripts/restore.sh" ]; then
  echo "drill-restore: scripts/restore.sh not found — run this from the checkout root" >&2
  exit 1
fi

set -a
. ./.env
set +a

if [ -z "${NEXTTIME_DATA:-}" ]; then
  echo "drill-restore: .env must set NEXTTIME_DATA" >&2
  exit 1
fi

# --------------------------------------------------------------------------------------------
# PASS/FAIL helpers — abort on the first FAIL, same contract accept_s1.sh/accept_s2.sh use.
# --------------------------------------------------------------------------------------------

pass() {
  printf 'PASS %s %s\n' "$1" "$2"
}

fail() {
  printf 'FAIL %s %s\n' "$1" "$2" >&2
  exit 1
}

WORK=$(mktemp -d /tmp/nt-drill-restore.XXXXXX) || {
  echo "drill-restore: mktemp failed" >&2
  exit 1
}
RESTORE_LOG="$WORK/restore.log"
# The staging directory restore.sh names in its "extracting … into staging dir" line. That line is
# printed once restore.sh has created the directory and before tar writes anything into it, so a
# run that fails or is cut off mid-extraction still names it (credentials review on #1750: reading
# only the "files staged at" line, printed after a successful extraction, left a half-staged copy,
# keys.json included, behind).
read_stage_dir() {
  [ -z "$STAGE_DIR" ] && [ -f "$RESTORE_LOG" ] || return 0
  STAGE_DIR=$(sed -n "s/^restore: extracting '.*' into staging dir \(.*\) (not the live dirs)\$/\1/p" "$RESTORE_LOG" | tail -1)
}
# The staged files are key material: removed on every exit, failure included, unless --keep. Only
# a directory restore.sh itself reported, of its own shape $NEXTTIME_DATA/restore/<UTC ts>, is ever
# removed.
remove_stage() {
  [ -n "$STAGE_DIR" ] || return 0
  # Already gone: restore.sh removes what it staged when it fails or is interrupted mid-extraction.
  if [ ! -e "$STAGE_DIR" ]; then
    STAGE_DIR=""
    return 0
  fi
  if [ "$KEEP" -eq 1 ]; then
    echo "cleanup: --keep set, staged files left at $STAGE_DIR — key material, remove it when done: rm -rf '$STAGE_DIR'"
    return 0
  fi
  case "$STAGE_DIR" in
    "$NEXTTIME_DATA"/restore/[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z) ;;
    *)
      echo "drill-restore: not removing unexpected staging path $STAGE_DIR" >&2
      return 1
      ;;
  esac
  rm -rf "$STAGE_DIR" && STAGE_DIR=""
}
# The first thing each handler does: with the terminal gone its first write fails, and a SIGPIPE (or
# a second signal) arriving inside the handler ended the drill there, before it dropped or removed
# anything (credentials review on #1750).
handler_mode() {
  trap '' INT TERM HUP PIPE
}
cleanup_tmp() {
  handler_mode
  read_stage_dir
  remove_stage || true
  rm -rf "$WORK"
}
# A signal must end the run: trapped to cleanup alone, the drill went on after $WORK was gone, and
# drop_failed_target could no longer read the throwaway database's name (credentials review on
# #1750). dash defers the trap until the running restore.sh returns, so the log is complete here.
on_signal() {
  handler_mode
  echo "drill-restore: interrupted" >&2
  drop_failed_target
  exit 130
}
trap cleanup_tmp EXIT
trap on_signal INT TERM HUP PIPE

# --------------------------------------------------------------------------------------------
# Steps
# --------------------------------------------------------------------------------------------

preflight_step() {
  running=$(docker compose ps --status running --services 2>/dev/null)
  if [ -z "$running" ]; then
    fail "preflight-services" "docker compose ps returned nothing — is the stack up? (docker compose up -d postgres backup)"
  fi
  if ! printf '%s\n' "$running" | grep -qx "postgres"; then
    fail "preflight-services" "postgres not running — run: docker compose up -d postgres"
  fi
  pass "preflight-services" "postgres running"
}

# Resolves $DB_DUMP: the --db argument if given, else the newest existing dump, else a freshly
# triggered one.
resolve_dump_step() {
  if [ -n "$DB_DUMP" ]; then
    if [ ! -s "$DB_DUMP" ]; then
      fail "resolve-dump" "--db $DB_DUMP not found or empty"
    fi
    pass "resolve-dump" "using --db $DB_DUMP"
    return
  fi

  DB_DIR="${NEXTTIME_DATA}/backups/db"
  newest=""
  if [ -d "$DB_DIR" ]; then
    # POSIX pathname expansion sorts matches in ascending collating order — UTC-timestamped
    # filenames (backup.sh's own convention) therefore sort chronologically; the last match is
    # the newest. `2>/dev/null` + the literal-glob fallback check handles "no matches yet".
    # `[0-9]`: backup.sh's own names only — a foreign `nexttime-pre-*.dump` would sort last.
    for f in "$DB_DIR"/nexttime-[0-9]*.dump; do
      [ -e "$f" ] && newest="$f"
    done
  fi

  if [ -n "$newest" ]; then
    DB_DUMP="$newest"
    pass "resolve-dump" "using newest existing dump: $DB_DUMP"
    return
  fi

  echo "drill-restore: no existing dump under $DB_DIR — triggering one now (docker compose run --rm -e BACKUP_NOW=1 backup)"
  backup_out=$(docker compose run --rm -e BACKUP_NOW=1 backup </dev/null 2>&1)
  backup_rc=$?
  if [ "$backup_rc" -ne 0 ]; then
    fail "resolve-dump" "BACKUP_NOW=1 backup run exited $backup_rc: $(printf '%s' "$backup_out" | tail -20)"
  fi

  newest=""
  if [ -d "$DB_DIR" ]; then
    for f in "$DB_DIR"/nexttime-[0-9]*.dump; do
      [ -e "$f" ] && newest="$f"
    done
  fi
  if [ -z "$newest" ]; then
    fail "resolve-dump" "BACKUP_NOW=1 backup run succeeded but no dump appeared under $DB_DIR"
  fi
  DB_DUMP="$newest"
  pass "resolve-dump" "triggered a fresh backup, using: $DB_DUMP"
}

# Runs the documented restore procedure verbatim (scripts/restore.sh --db <dump>, no
# --target-db — restore.sh's own default is a fresh, never-existed-before nexttime_restore_<ts>,
# so this can never land on the live `nexttime` database), then parses the target database name
# and table count out of restore.sh's own printed summary line rather than re-deriving either —
# a single source of truth for "did the restore actually produce tables".
# A failed run must not leave its throwaway database behind (2026-10-01, closing wave C10: two
# drills that failed mid-restore each left an empty nexttime_restore_<ts> in pg_database). Only a
# name matching restore.sh's own default `nexttime_restore_<ts>` — read back from restore.sh's
# "target db = ..." line — is ever dropped: this script never passes --target-db, so any other
# name is not this run's. Best effort: the caller still reports the original FAIL.
drop_failed_target() {
  [ "$KEEP" -eq 1 ] && return 0
  [ "$DB_DROPPED" -eq 0 ] && [ -f "$RESTORE_LOG" ] || return 0
  failed_db=$(sed -n 's/^restore: target db *= \(nexttime_restore_[0-9A-Z]*\)$/\1/p' "$RESTORE_LOG" | tail -1)
  [ -n "$failed_db" ] || return 0
  if docker compose exec -T postgres psql -U nexttime -d postgres -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE IF EXISTS \"$failed_db\";" </dev/null >/dev/null 2>&1; then
    echo "drill-restore: dropped this failed run's throwaway database $failed_db" >&2
  else
    echo "drill-restore: could not drop $failed_db — drop it by hand" >&2
  fi
}

# Resolves $FILES_TGZ: the archive taken with the dump (same <ts>), else the newest one.
resolve_files_step() {
  [ "$FILES" -eq 1 ] || return 0
  FILES_DIR="${NEXTTIME_DATA}/backups/files"
  dump_ts=$(basename "$DB_DUMP" | sed -n 's/^nexttime-\([0-9][0-9]*T[0-9][0-9]*Z\)\.dump$/\1/p')
  if [ -n "$dump_ts" ] && [ -s "$FILES_DIR/files-$dump_ts.tgz" ]; then
    FILES_TGZ="$FILES_DIR/files-$dump_ts.tgz"
    pass "resolve-files" "using the archive taken with the dump: $FILES_TGZ"
    return
  fi
  for f in "$FILES_DIR"/files-[0-9]*.tgz; do
    [ -e "$f" ] && FILES_TGZ="$f"
  done
  if [ -z "$FILES_TGZ" ]; then
    fail "resolve-files" "no files-<ts>.tgz under $FILES_DIR (every backup writes one next to its dump; --no-files drills the database only)"
  fi
  pass "resolve-files" "no archive with the dump's timestamp, using the newest: $FILES_TGZ"
}

restore_step() {
  if [ -n "$FILES_TGZ" ]; then
    sh scripts/restore.sh --db "$DB_DUMP" --files "$FILES_TGZ" </dev/null >"$RESTORE_LOG" 2>&1
  else
    sh scripts/restore.sh --db "$DB_DUMP" </dev/null >"$RESTORE_LOG" 2>&1
  fi
  restore_rc=$?
  read_stage_dir
  if [ "$restore_rc" -ne 0 ]; then
    drop_failed_target
    fail "restore" "scripts/restore.sh exited $restore_rc: $(tail -30 "$RESTORE_LOG")"
  fi

  # restore.sh's own line: "restore: 'nexttime_restore_<ts>' now has <N> table(s) in schema public"
  summary_line=$(grep "now has" "$RESTORE_LOG" | tail -1)
  TARGET_DB=$(printf '%s\n' "$summary_line" | sed -n "s/^restore: '\([^']*\)' now has .*/\1/p")
  TABLE_COUNT=$(printf '%s\n' "$summary_line" | sed -n 's/.* now has \([0-9][0-9]*\) table(s).*/\1/p')

  if [ -z "$TARGET_DB" ] || [ -z "$TABLE_COUNT" ]; then
    drop_failed_target
    fail "restore" "could not parse target db/table count from restore.sh output: $(tail -30 "$RESTORE_LOG")"
  fi
  pass "restore" "restored into $TARGET_DB from $DB_DUMP"

  if [ "$TABLE_COUNT" -le 0 ] 2>/dev/null; then
    drop_failed_target
    fail "restore-table-count" "$TARGET_DB has $TABLE_COUNT table(s) in schema public — expected > 0 (empty/corrupt restore)"
  fi
  pass "restore-table-count" "$TARGET_DB has $TABLE_COUNT table(s) in schema public"
}

# legacy 1070: what restore.sh staged matches the archive. Regular files only (directories,
# links and the like carry no bytes to compare); names tar prints with escapes (non-ASCII, control
# characters) are left out of the sample, since the listing does not give their real spelling.
# Three passes over the archive in all, whatever its size: restore.sh's own extraction, one listing
# and one sha256 pass over the sampled members (GNU tar's --to-command, nothing written to disk).
files_step() {
  [ -n "$FILES_TGZ" ] || return 0
  if [ -z "$STAGE_DIR" ] || [ ! -d "$STAGE_DIR" ] ||
    ! grep -qxF "restore: files staged at $STAGE_DIR — review and copy into place manually; nothing live was touched" "$RESTORE_LOG"; then
    fail "files-staged" "restore.sh did not report a staging directory: $(tail -15 "$RESTORE_LOG")"
  fi
  pass "files-staged" "restore.sh staged $FILES_TGZ at $STAGE_DIR"

  # perm owner size date time name: the name is everything from the sixth field on.
  tar -tvzf "$FILES_TGZ" >"$WORK/listing" || fail "files-dirs" "could not list $FILES_TGZ"
  awk '{ name = $0; for (i = 1; i <= 5; i++) sub(/^[^ ]+ +/, "", name); sub(/\/.*/, "", name); print name }' \
    "$WORK/listing" | sort -u >"$WORK/dirs"
  missing_dirs=""
  while read -r d; do
    [ -d "$STAGE_DIR/$d" ] || missing_dirs="$missing_dirs $d"
  done <"$WORK/dirs"
  [ -z "$missing_dirs" ] || fail "files-dirs" "in the archive but not staged:$missing_dirs"
  pass "files-dirs" "every top-level directory came back: $(tr '\n' ' ' <"$WORK/dirs")"

  awk '/^-/ { name = $0; for (i = 1; i <= 5; i++) sub(/^[^ ]+ +/, "", name); print $1 "\t" name }' \
    "$WORK/listing" | grep -v '\\' >"$WORK/files"
  total=$(grep -c . "$WORK/files")
  [ "$total" -gt 0 ] || fail "files-sample" "$FILES_TGZ holds no regular file to compare"
  step=$(((total + SAMPLE - 1) / SAMPLE))
  awk -v step="$step" '(NR - 1) % step == 0' "$WORK/files" >"$WORK/sample"
  cut -f2- "$WORK/sample" >"$WORK/names"
  # shellcheck disable=SC2016 # $TAR_FILENAME is for the shell tar starts, not this one
  if ! tar -xzf "$FILES_TGZ" -T "$WORK/names" \
    --to-command='printf "%s\t" "$TAR_FILENAME"; sha256sum' >"$WORK/sums"; then
    fail "files-sample" "could not read the sampled files back out of $FILES_TGZ"
  fi

  checked=0
  tab=$(printf '\t')
  while IFS="$tab" read -r perm name; do
    staged="$STAGE_DIR/$name"
    [ -f "$staged" ] || fail "files-sample" "$name is in the archive but was not staged"
    staged_perm=$(stat -c %A "$staged")
    [ "$staged_perm" = "$perm" ] || fail "files-sample" "$name came back $staged_perm, archived $perm"
    want=$(awk -F "$tab" -v n="$name" '$1 == n { h = $2 } END { sub(/ .*/, "", h); print h }' "$WORK/sums")
    got=$(sha256sum <"$staged" | cut -d' ' -f1)
    [ -n "$want" ] || fail "files-sample" "$name: no checksum from the archive"
    [ "$want" = "$got" ] || fail "files-sample" "$name differs from the archive (sha256 $got, archived $want)"
    checked=$((checked + 1))
  done <"$WORK/sample"
  pass "files-sample" "$checked of $total archived files byte-identical with their modes kept"
}

drop_step() {
  if [ "$KEEP" -eq 1 ]; then
    echo "cleanup: --keep set, leaving $TARGET_DB in place for inspection"
    echo "  docker compose exec -T postgres psql -U nexttime -d $TARGET_DB -c '\\dt'"
    echo "  docker compose exec -T postgres psql -U nexttime -d postgres -c 'DROP DATABASE \"$TARGET_DB\";'"
    return
  fi

  docker compose exec -T postgres psql -U nexttime -d postgres -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE \"$TARGET_DB\";" </dev/null >/dev/null
  drop_rc=$?
  if [ "$drop_rc" -ne 0 ]; then
    fail "drop-temp-db" "DROP DATABASE \"$TARGET_DB\" exited $drop_rc"
  fi

  still_there=$(docker compose exec -T postgres psql -U nexttime -d postgres -t -A \
    -c "select 1 from pg_database where datname = '$TARGET_DB';" </dev/null 2>/dev/null | tr -d '[:space:]')
  if [ -n "$still_there" ]; then
    fail "drop-temp-db" "$TARGET_DB still present in pg_database after DROP DATABASE"
  fi
  DB_DROPPED=1
  pass "drop-temp-db" "$TARGET_DB dropped"
}

# --------------------------------------------------------------------------------------------
# Run
# --------------------------------------------------------------------------------------------

preflight_step
resolve_dump_step
resolve_files_step
restore_step
files_step
drop_step
remove_stage || fail "files-cleanup" "could not remove $STAGE_DIR — key material, remove it by hand"
[ "$KEEP" -eq 1 ] || [ -z "$FILES_TGZ" ] || pass "files-cleanup" "staged files removed"

echo "DRILL-RESTORE OK"
exit 0

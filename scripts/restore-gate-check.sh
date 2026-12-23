#!/bin/sh
# restore-gate-check.sh — after a database restore, list what the gates ran that the restored
# database does not know is finished (legacy 1070; docs/runbooks/backup-restore.md "恢复后核对").
# Read-only: it reads the gates' own idempotency stores and runs one SELECT.
#
# A dump is a point in time T0. Every gate keeps, in its own data directory, the record of each
# apply it was asked to run (packages/gatekeeper-base/src/idempotency-store.ts, keyed by the
# ActionRequest's id). Those live files go on recording after T0, the restored database does not,
# so comparing the two shows what happened in between:
#
#   unknown    the gate ran it (done / failed / orphaned) for a member the restored database has, and
#              there is no such ActionRequest: it was created after T0. The target system may have
#              changed with no record left in the platform. Check that system by hand; do not re-run
#              it.
#   unfinished the restored database has it, still short of an end state; once the stack runs the
#              kernel dispatches it again under the same id (or its reaper asks the gate), and the
#              gate answers from its store instead of running it twice.
#   contradicted the restored database ended it without running it (rejected, expired, denied,
#              withdrawn) and the gate ran it all the same: an approval decided after T0 that the
#              platform has since lost, then a reaper or a person closed the restored copy. Check the
#              target system by hand, as for unknown.
#   unplaced   no such ActionRequest, and the member it ran for (the entry's `onBehalfOf`) is neither
#              in the restored database nor in a purge record, or the entry names none. Either its
#              workspace was created, or the member joined, after T0 — a loss, as for unknown — or
#              the workspace was purged before purges recorded their members. `stored=` tells them
#              apart: an entry stored before T0 was missing from the database already.
#
# Purging a workspace deletes its ActionRequests and leaves the gates' records (legacy 1178). The
# purge's own audit row (`platform.workspace_purged`, `payload.principalIds`) names the members it
# deleted, so an entry of one of them is accounted for: it is counted as `purged` in the summary and
# not listed.
#
# `stored=` is when the entry took the state it holds. A gate from before legacy 1178 was fixed
# rewrote every entry's time at each write, so its entries carry the time of its last write: too late
# at most, never too early.
#
# Rows the gate closed without running (`not_received`) and rows both sides agree on are not
# listed. Run it from the checkout root with the gates' live stores in place — the restore must not
# have put back an older copy of gatekeepers/ or gate-host/ (docs/runbooks/host-gatekeepers.md
# §8.1). The gate directories are owned by the gates' own uid, so this usually needs sudo.
#
# Usage: sh scripts/restore-gate-check.sh [--db <database>]   (default: nexttime)
# Output: one `CHECK <unknown|unfinished|contradicted|unplaced> <gate dir> <ActionRequest id>
# gate=<status> platform=<status> stored=<time>` line per row, oldest first within each kind, then
# `SUMMARY unknown=<n> unfinished=<m> contradicted=<k> unplaced=<u> purged=<p>`.
# Exit 0 when the check ran (whatever it found), 1 when it could not.

set -eu

DB=nexttime
while [ $# -gt 0 ]; do
	case "$1" in
		--db)
			DB="${2:-}"
			shift 2
			;;
		*)
			echo "restore-gate-check: unknown argument: $1" >&2
			exit 1
			;;
	esac
done
case "$DB" in
	'' | *[!A-Za-z0-9_]*)
		echo "restore-gate-check: --db must be a plain database name" >&2
		exit 1
		;;
esac

if [ -z "${NEXTTIME_DATA:-}" ] && [ -f ./.env ]; then
	set -a
	. ./.env
	set +a
fi
if [ -z "${NEXTTIME_DATA:-}" ]; then
	echo "restore-gate-check: NEXTTIME_DATA is not set (run from the checkout root, next to .env)" >&2
	exit 1
fi

stores=""
for f in "$NEXTTIME_DATA"/gatekeepers/*/idempotency-store.json "$NEXTTIME_DATA"/gate-host/*/idempotency-store.json; do
	[ -e "$f" ] || continue
	if [ ! -r "$f" ]; then
		echo "restore-gate-check: cannot read $f — run with sudo (the gate directories belong to the gates' uid)" >&2
		exit 1
	fi
	stores="$stores $f"
done
if [ -z "$stores" ]; then
	echo "SUMMARY unknown=0 unfinished=0 contradicted=0 unplaced=0 purged=0 (no gate has an idempotency store under $NEXTTIME_DATA)"
	exit 0
fi

# The store is pretty-printed JSON (two-space indent): an entry's key sits four spaces deep, its time
# six, its own status and `onBehalfOf` eight; anything deeper is the stored answer's data. Every key,
# id-shaped or not, is checked against the ActionRequest id shape (as are the directory names and the
# other fields) before anything goes into SQL: a value the check cannot read stops it rather than
# being skipped.
rows=$(
	# shellcheck disable=SC2086 # one path per word; paths come from the glob above
	awk -v root="$NEXTTIME_DATA/" '
		function text(line) { sub(/^ *"[A-Za-z]*": "/, "", line); sub(/",?$/, "", line); return line }
		/^    "/ {
			key = $1; sub(/^"/, "", key); sub(/":$/, "", key)
			status = ""; member = "-"; stored = "-"
		}
		/^      "storedAt": "/ { stored = text($0) }
		/^        "status": "/ { status = text($0); if (status == "") status = "(empty)" }
		/^        "onBehalfOf": "/ { member = text($0) }
		/^    }/ {
			# No status at all: a record from before gates reserved a key, which the store drops too.
			if (status == "" || status == "not_received") next
			gate = FILENAME
			if (index(gate, root) == 1) gate = substr(gate, length(root) + 1)
			sub(/\/idempotency-store\.json$/, "", gate)
			print gate, key, status, stored, member
		}' $stores
)

values=""
count=0
for_rows=$(printf '%s\n' "$rows" | grep -c . || true)
if [ "$for_rows" -gt 0 ]; then
	while read -r gate key status stored member; do
		printf '%s\n' "$gate" | grep -Eq '^[A-Za-z0-9._/-]+$' || { echo "restore-gate-check: unexpected gate directory name: $gate" >&2; exit 1; }
		printf '%s\n' "$key" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' || { echo "restore-gate-check: unexpected key in $gate: $key" >&2; exit 1; }
		printf '%s\n' "$status" | grep -Eq '^[a-z_]+$' || { echo "restore-gate-check: unexpected status in $gate: $status" >&2; exit 1; }
		printf '%s\n' "$stored" | grep -Eq '^(-|[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z)$' || { echo "restore-gate-check: unexpected storedAt in $gate for $key" >&2; exit 1; }
		if [ "$member" = '-' ]; then
			member_sql='null::uuid'
		else
			printf '%s\n' "$member" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' || { echo "restore-gate-check: unexpected onBehalfOf in $gate for $key" >&2; exit 1; }
			member_sql="'$member'::uuid"
		fi
		[ "$count" -gt 0 ] && values="$values,"
		values="$values ('$gate', '$key'::uuid, '$status', '$stored', $member_sql)"
		count=$((count + 1))
	done <<EOF
$rows
EOF
fi
if [ "$count" -eq 0 ]; then
	echo "SUMMARY unknown=0 unfinished=0 contradicted=0 unplaced=0 purged=0 (the gates hold no run apply)"
	exit 0
fi

# The ActionRequest end states (governance/0021's status CHECK): executed, failed, verified and
# compensated went through a gate; rejected, expired, denied and withdrawn never reach one, so a
# gate that ran such a request contradicts the restored row.
out=$(
	docker compose exec -T postgres psql -U nexttime -d "$DB" -v ON_ERROR_STOP=1 -q -t -A -F ' ' <<SQL
set default_transaction_read_only = on;
with g(gate, id, gate_status, stored, member) as (values $values),
purged(member) as (
  select p.id from audit_records a, jsonb_array_elements_text(a.payload -> 'principalIds') p(id)
   where a.workspace_id is null and a.action = 'platform.workspace_purged')
select case when ar.id is null and exists (select 1 from principals p where p.id = g.member)
              then 'unknown'
            when ar.id is null and exists (select 1 from purged where purged.member = g.member::text)
              then 'purged'
            when ar.id is null then 'unplaced'
            when ar.status in ('rejected', 'expired', 'denied', 'withdrawn') then 'contradicted'
            else 'unfinished' end,
       g.gate, g.id, 'gate=' || g.gate_status, 'platform=' || coalesce(ar.status, 'none'),
       'stored=' || g.stored
  from g left join action_requests ar on ar.id = g.id
 where ar.id is null
    or ar.status not in ('executed', 'failed', 'verified', 'compensated')
 order by 1, g.stored, 2, 3;
SQL
) || {
	echo "restore-gate-check: the query against '$DB' failed" >&2
	exit 1
}
printf '%s\n' "$out" | grep . | grep -v '^purged ' | sed 's/^/CHECK /' || true
unknown=$(printf '%s\n' "$out" | grep -c '^unknown ' || true)
unfinished=$(printf '%s\n' "$out" | grep -c '^unfinished ' || true)
contradicted=$(printf '%s\n' "$out" | grep -c '^contradicted ' || true)
unplaced=$(printf '%s\n' "$out" | grep -c '^unplaced ' || true)
purged=$(printf '%s\n' "$out" | grep -c '^purged ' || true)
echo "SUMMARY unknown=$unknown unfinished=$unfinished contradicted=$contradicted unplaced=$unplaced purged=$purged (of $count apply records the gates hold)"

#!/usr/bin/env bash
# בדיקת גיבוי ושחזור ל-Firestore ול-Storage. מריצים ב-Cloud Shell בחשבון בעלים של הפרויקט:
#   bash scripts/backup-drill.sh [project-id]
#
# מה הסקריפט עושה:
# 1. מוודא שיש תזמון גיבוי יומי עם שמירה של 14 יום (ויוצר אותו אם אין).
# 2. בודק ש-Object Versioning ו-Soft delete פעילים על ה-bucket של המסמכים.
# 3. משחזר את הגיבוי האחרון למסד נתונים זמני, משווה ספירות רשומות מול המסד החי, ומוחק את המסד הזמני.
# הסקריפט לא משנה את המסד החי ולא מדפיס תוכן של רשומות, רק ספירות.
set -euo pipefail

P="${1:-lawtics-studio}"
DB='(default)'
BUCKET="gs://${P}.firebasestorage.app"
DRILL_DB="restore-drill-$(date +%Y%m%d-%H%M)"
TOKEN() { gcloud auth print-access-token; }

ok() { echo "  ✓ $*"; }
warn() { echo "  ! $*"; }

echo "פרויקט: $P"
echo
echo "1. תזמון גיבוי"
schedules=$(gcloud firestore backups schedules list --database="$DB" --project="$P" --format='csv[no-heading](name,retention,weeklyRecurrence.day)' 2>/dev/null || true)
if [[ -z "$schedules" ]]; then
  warn "אין תזמון גיבוי. יוצר גיבוי יומי עם שמירה של 14 יום"
  gcloud firestore backups schedules create --database="$DB" --recurrence=daily --retention=14d --project="$P"
  ok "נוצר. הגיבוי הראשון יהיה זמין תוך 24 שעות; הריצו את הסקריפט שוב מחר לבדיקת השחזור"
else
  while IFS=, read -r name retention weekly; do
    id="${name##*/}"
    if [[ -n "$weekly" ]]; then ok "תזמון שבועי ($weekly), שמירה $(( ${retention%s} / 86400 )) ימים"; continue; fi
    if [[ "$retention" != "1209600s" ]]; then
      warn "תזמון יומי עם שמירה של $(( ${retention%s} / 86400 )) ימים. מעדכן ל-14 יום, כמו במדיניות הפרטיות"
      gcloud firestore backups schedules update --database="$DB" --backup-schedule="$id" --retention=14d --project="$P" >/dev/null
    fi
    ok "תזמון יומי, שמירה 14 יום"
  done <<< "$schedules"
fi

echo
echo "2. Storage"
versioning=$(gcloud storage buckets describe "$BUCKET" --format='value(versioning_enabled)' 2>/dev/null || echo "")
if [[ "$versioning" != "True" ]]; then
  warn "Object Versioning כבוי. מפעיל"
  gcloud storage buckets update "$BUCKET" --versioning
fi
ok "Object Versioning פעיל"
soft=$(gcloud storage buckets describe "$BUCKET" --format='value(soft_delete_policy.retentionDurationSeconds)' 2>/dev/null || echo "")
if [[ -n "$soft" && "$soft" != "0" ]]; then ok "Soft delete: $((soft / 86400)) ימים"; else warn "Soft delete כבוי (מומלץ 7 ימים לפחות)"; fi

echo
echo "3. שחזור לבדיקה"
backup=$(gcloud firestore backups list --project="$P" --format='csv[no-heading](name,database,state,snapshotTime)' |
  awk -F, '$2 ~ /\/databases\/\(default\)$/ && $3 == "READY"' | sort -t, -k4 -r | head -1 | cut -d, -f1)
if [[ -z "$backup" ]]; then
  warn "אין עדיין גיבוי מוכן. נסו שוב אחרי הגיבוי היומי הראשון"
  exit 0
fi
ok "הגיבוי האחרון: $backup"

count() { # count <database> <collectionGroup>
  local body="{\"structuredAggregationQuery\":{\"structuredQuery\":{\"from\":[{\"collectionId\":\"$2\",\"allDescendants\":true}]},\"aggregations\":[{\"alias\":\"n\",\"count\":{}}]}}"
  local out
  out=$(curl -sf -X POST -H "Authorization: Bearer $(TOKEN)" -H 'Content-Type: application/json' \
    "https://firestore.googleapis.com/v1/projects/$P/databases/$1/documents:runAggregationQuery" -d "$body") || return 1
  python3 -c 'import json,sys; r=json.loads(sys.argv[1]); print(r[0]["result"]["aggregateFields"]["n"]["integerValue"])' "$out" 2>/dev/null
}

# A freshly restored database can answer one query and still fail the next while the restore finishes.
count_retry() {
  local n
  for _ in 1 2 3 4 5 6; do
    if n=$(count "$1" "$2") && [[ "$n" =~ ^[0-9]+$ ]]; then echo "$n"; return 0; fi
    sleep 20
  done
  echo "?"
}

cleanup() {
  echo "  מוחק את המסד הזמני $DRILL_DB"
  gcloud firestore databases delete --database="$DRILL_DB" --project="$P" --quiet >/dev/null 2>&1 || warn "לא נמחק; מחקו ידנית: gcloud firestore databases delete --database=$DRILL_DB --project=$P"
}
trap cleanup EXIT

gcloud firestore databases restore --source-backup="$backup" --destination-database="$DRILL_DB" --project="$P" >/dev/null
echo "  משחזר ל-$DRILL_DB (בדרך כלל כמה דקות)…"
for i in $(seq 1 90); do
  if n=$(count "$DRILL_DB" orgs) && [[ "$n" =~ ^[1-9][0-9]*$ ]]; then break; fi
  n=
  sleep 20
done
[[ -n "${n:-}" ]] || { warn "השחזור לא הסתיים תוך 30 דקות"; exit 1; }

printf "\n  %-12s %10s %10s\n" "אוסף" "גיבוי" "חי"
fail=0
for c in orgs members cases access documents drafts audit; do
  b=$(count_retry "$DRILL_DB" "$c")
  l=$(count_retry "$DB" "$c")
  printf "  %-12s %10s %10s\n" "$c" "$b" "$l"
  if [[ ! "$b" =~ ^[0-9]+$ ]] || [[ "$c" == orgs && "$b" == 0 ]]; then fail=1; fi
done
echo
if [[ $fail == 0 ]]; then
  ok "השחזור הצליח. הפרשים קטנים בין הגיבוי למסד החי הם שינויים שנעשו מאז הגיבוי"
else
  warn "חלק מהספירות בגיבוי נכשלו או ריקות. הריצו שוב, ואם זה חוזר בדקו את הגיבוי"
  exit 1
fi

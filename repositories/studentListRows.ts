import type { FeatureAccessState, ProductCourse, ProductPlan, ProductSubscription, ProductUser } from "@/contracts/product";
import { FEATURE_KEYS, type StudentListQuery, type StudentListResponse } from "@/contracts/student-management";
import { isCurrentSubscription } from "@/modules/student-management/featureAccess";
import { persistenceEnabled } from "@/services/persistence/config";
import type { query } from "@/services/persistence/db";
import { withProductSnapshot } from "./productRepository";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

type Read = typeof query;
type SortKey = Pick<ProductUser, "id" | "createdAt">;
export type StudentListUser = Pick<ProductUser, "id" | "nickname" | "email" | "createdAt" | "deactivatedAt" | "emailVerifiedAt" | "emailExemption">;
export type StudentListOverride = Pick<FeatureAccessState["overrides"][number], "userId" | "feature" | "value">;
type StudentListData = {
  users: StudentListUser[];
  subscriptions: ProductSubscription[];
  plans: ProductPlan[];
  courses: Pick<ProductCourse, "id" | "title">[];
  overrides: StudentListOverride[];
};
type PageKeys = Pick<StudentListResponse, "total" | "counts"> & {
  ids: string[];
  sortKeys: SortKey[];
};

export function studentListOrder(a: SortKey, b: SortKey) {
  return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
}

const learner = "u.role='student' AND u.status<>'disabled' AND COALESCE(u.extra->>'mergedIntoUserId','')=''";
const inactive = "(COALESCE(u.extra->>'deactivatedAt','')<>'')";
const subscriptionState = "s.payload->>'state' IN ('active','cancel_at_period_end','grace')";
const subscriptionEnd = `(CASE WHEN s.payload->>'state'='grace'
  THEN COALESCE(NULLIF(s.payload->>'graceEndsAt',''),s.payload->>'validTo')
  ELSE s.payload->>'validTo' END)`;
const ascii = (value: string) => `octet_length(${value})=char_length(${value})`;
// These UTC spellings support exact lexical comparison. Other stored values
// still use the product clock's Date.parse, including its month-end handling.
const isoEnd = "^[0-9]{4}-((01|03|05|07|08|10|12)-(0[1-9]|[12][0-9]|3[01])|(04|06|09|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|1[0-9]|2[0-8]))T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$";
const isoSort = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$";

const accessSource = "authority AS MATERIALIZED (SELECT EXISTS (SELECT FROM student_access_state) AS relational)";
const legacyOverrides = `COALESCE((SELECT content::json#>'{featureAccess,overrides}'
  FROM app_files WHERE path='learning_guide/product.json' AND storage='db'), '[]'::json)`;

// Permit inline historical overrides until 064's import is committed.
const coverage = `auth_ready AND ${rowCoverage(["users", "subscriptions", "plans", "courses"])}
  AND CASE WHEN relational THEN true ELSE
    NOT EXISTS (SELECT FROM app_files WHERE path='learning_guide/product.json' AND storage<>'db')
    AND NOT EXISTS (SELECT FROM orm_rows WHERE table_name='doc:featureAccess')
  END`;

async function nonAsciiMatches(read: Read, needle: string, status: StudentListQuery["status"]) {
  // JavaScript Unicode case folding is independent of the database locale.
  const { rows } = await read<Pick<StudentListUser, "id" | "nickname">>(`
    SELECT id,nickname FROM auth_users u WHERE ${learner}
      AND ($1::text IS NULL OR ${inactive}=($1='inactive'))
      AND NOT (${ascii("u.nickname")} AND ${ascii("u.id")})`, [status ?? null]);
  return rows.filter(user => user.nickname.toLowerCase().includes(needle) || user.id.toLowerCase() === needle).map(user => user.id);
}

const subscriptionKind = (param: string) => `
  AND (${param}<>'grace' OR s.payload->>'state'='grace')
  AND (${param}<>'ending' OR s.payload->>'state'='cancel_at_period_end' OR s.payload->'cancelAtPeriodEnd'='true'::jsonb)`;

async function legacyCurrent(read: Read, input: StudentListQuery, at: number) {
  const { rows } = await read<{ id: string; payload: ProductSubscription }>(`
    SELECT s.id,s.payload FROM orm_rows s JOIN auth_users u ON u.id=s.payload->>'userId'
    WHERE s.table_name='subscriptions' AND ${subscriptionState} AND ${learner}
      AND ($1::text IS NULL OR ${inactive}=($1='inactive'))
      ${subscriptionKind("$2::text")}
      AND ${subscriptionEnd} !~ $3`, [input.status ?? null, input.subscription, isoEnd]);
  return rows.filter(row => isCurrentSubscription(row.payload, at)).map(row => row.id);
}

async function readPageKeys(read: Read, input: StudentListQuery, at: number, now: string, offset: number) {
  const needle = input.q?.toLowerCase() || null;
  const impossibleSearch = needle !== null && needle.includes("\0");
  const search = impossibleSearch ? null : needle;
  const unicodeIds = search ? await nonAsciiMatches(read, search, input.status) : [];
  const legacyIds = input.subscription ? await legacyCurrent(read, input, at) : [];
  const { rows: [page] } = await read<PageKeys>(`
    WITH ${accessSource},
    eligible AS MATERIALIZED (SELECT relational FROM product_row_state CROSS JOIN authority WHERE ${coverage}),
    learners AS MATERIALIZED (
      SELECT u.id,u.created_at,u.email,u.nickname,${inactive} AS inactive
      FROM auth_users u CROSS JOIN eligible WHERE ${learner}
    ), legacy_source AS MATERIALIZED (
      SELECT ${legacyOverrides} AS overrides FROM eligible WHERE NOT relational AND $5::text IS NOT NULL
    ), legacy AS MATERIALIZED (
      SELECT item->>'userId' AS user_id,item->>'feature' AS feature
      FROM legacy_source CROSS JOIN LATERAL json_array_elements(overrides) AS item
    ), filtered AS MATERIALIZED (
      SELECT u.id,u.created_at FROM learners u CROSS JOIN eligible e
      WHERE NOT $12::boolean
        AND ($2::text IS NULL OR strpos(u.email,$2)>0
          OR (${ascii("u.nickname")} AND strpos(lower(u.nickname COLLATE "C"),$2)>0)
          OR (${ascii("u.id")} AND lower(u.id COLLATE "C")=$2)
          OR u.id=ANY($10::text[]))
        AND ($3::text IS NULL OR u.inactive=($3='inactive'))
        AND CASE WHEN $4::text IS NULL THEN true ELSE (EXISTS (
          SELECT FROM orm_rows s WHERE s.table_name='subscriptions' AND s.payload->>'userId'=u.id
            AND ${subscriptionState} ${subscriptionKind("$4")}
            AND (s.id=ANY($11::text[]) OR (${subscriptionEnd} ~ $13 AND ${subscriptionEnd} COLLATE "C" > $7))
        ))=($4<>'none') END
        AND CASE WHEN $5::text IS NULL THEN true ELSE (CASE WHEN e.relational THEN EXISTS (
          SELECT FROM student_access_overrides WHERE user_id=u.id AND feature=ANY($6::text[])
            AND ($5 IN ('none','any') OR feature=$5)
        ) ELSE EXISTS (
          SELECT FROM legacy WHERE user_id=u.id AND feature=ANY($6::text[])
            AND ($5 IN ('none','any') OR feature=$5)
        ) END)=($5<>'none') END
    ), summary AS (
      SELECT count(*)::int AS total,COALESCE(bool_and(created_at~$14 AND id~'^[A-Za-z0-9_-]+$'),true) AS sql_order FROM filtered
    )
    SELECT summary.total, (SELECT jsonb_build_object('total',count(*),'active',count(*) FILTER (WHERE NOT inactive),
      'inactive',count(*) FILTER (WHERE inactive)) FROM learners) AS counts,
      -- Product IDs use letters, digits, underscore and hyphen. JS sorts
      -- underscore before hyphen and lowercase before uppercase on a case tie.
      CASE WHEN sql_order THEN ARRAY(SELECT id FROM filtered ORDER BY created_at COLLATE "C" DESC,
        translate(lower(id COLLATE "C"),'_-','!$') COLLATE "C" DESC,id COLLATE "C" ASC LIMIT $8 OFFSET $9)
      ELSE ARRAY[]::text[] END AS ids,
      CASE WHEN sql_order THEN ARRAY[]::jsonb[] ELSE ARRAY(
        SELECT jsonb_build_object('id',id,'createdAt',created_at) FROM filtered
      ) END AS "sortKeys"
    FROM eligible CROSS JOIN summary`, [requiredMigrations, search, input.status ?? null, input.subscription ?? null,
    input.special ?? null, [...FEATURE_KEYS], now, input.pageSize, offset, unicodeIds, legacyIds, impossibleSearch, isoEnd, isoSort]);
  return page;
}

async function readPageData(read: Read, ids: string[]) {
  const { rows: [data] } = await read<StudentListData>(`
    WITH ${accessSource},
    page AS (SELECT id,ordinal FROM unnest($1::text[]) WITH ORDINALITY AS p(id,ordinal)),
    subscriptions AS MATERIALIZED (
      SELECT s.id,s.payload,s.study_position FROM orm_rows s JOIN page p ON s.payload->>'userId'=p.id
      WHERE s.table_name='subscriptions' AND ${subscriptionState}
    )
    SELECT ARRAY(SELECT jsonb_build_object('id',u.id,'nickname',u.nickname,'email',u.email,'createdAt',u.created_at,
        'deactivatedAt',u.extra->'deactivatedAt','emailVerifiedAt',u.email_verified_at,'emailExemption',u.extra->'emailExemption')
      FROM page p JOIN auth_users u ON u.id=p.id ORDER BY p.ordinal) AS users,
      ARRAY(SELECT payload FROM subscriptions ORDER BY study_position NULLS LAST,id COLLATE "C") AS subscriptions,
      ARRAY(SELECT payload FROM orm_rows WHERE table_name='plans' AND id IN (SELECT payload->>'planId' FROM subscriptions)) AS plans,
      ARRAY(SELECT jsonb_build_object('id',id,'title',payload->'title') FROM orm_rows WHERE table_name='courses'
        AND id IN (SELECT COALESCE(NULLIF(payload->>'scopeId',''),payload->>'courseId') FROM subscriptions)) AS courses,
      CASE WHEN relational THEN ARRAY(
        SELECT jsonb_build_object('userId',o.user_id,'feature',o.feature,'value',o.value)
        FROM page p JOIN student_access_overrides o ON o.user_id=p.id
      ) ELSE ARRAY(
        SELECT legacy::jsonb FROM json_array_elements(${legacyOverrides}) AS legacy WHERE legacy->>'userId'=ANY($1::text[])
      ) END AS overrides
    FROM authority`, [ids]);
  return data;
}

export async function readStudentListRows(input: StudentListQuery, at: number) {
  if (!persistenceEnabled()) return undefined;
  const time = new Date(at);
  if (!Number.isFinite(time.valueOf())) return undefined;
  const now = time.toISOString();
  if (now.length !== 24) return undefined;
  const offset = (input.page - 1) * input.pageSize;
  return withProductSnapshot(async read => {
    const page = await readPageKeys(read, input, at, now, offset);
    if (!page) return undefined;
    // Preserve JS collation for unusual stored keys with just the matching
    // IDs and timestamps. The page data stays keyed in either case.
    const ids = page.sortKeys.length
      ? page.sortKeys.sort(studentListOrder).slice(offset, offset + input.pageSize).map(key => key.id)
      : page.ids;
    const data = ids.length ? await readPageData(read, ids) : null;
    return { counts: page.counts, total: page.total, data };
  });
}

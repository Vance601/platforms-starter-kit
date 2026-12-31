import { NextRequest, NextResponse } from "next/server";
import { sql } from "@vercel/postgres";
import { getCurrentUser } from "@/lib/current-user";
import { getDriverContext } from "@/lib/driver-session";
import { logAudit } from "@/lib/audit";
import { ensureStolenSchema } from "@/lib/stolen";
import { normalizeScanText } from "@/lib/scan-code";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

// Physical scan count (stock check) for a truck or a warehouse location.
//
// Chris or a driver picks a truck or the warehouse and scans every battery
// physically there. The app compares the scans with what the system expects
// and lists: matched, missing, unexpected (system says it is somewhere else or
// not in stock) and flagged-stolen-but-found.
//
// A scan during a count NEVER writes a stolen_scan_alerts row and NEVER emails
// management. A stolen-flagged battery simply comes back as
// "flagged stolen, found: restore?".
//
// Restore (owner/manager only) clears the stolen flag and puts the battery on
// the counted truck / in the counted warehouse, writes a battery_movements row
// and an audit_log row (battery.stolen.unmark).
//
//   GET                       -> targets (trucks + warehouse locations), recent counts, canRestore
//   GET ?id=<countId>         -> count + scans + comparison
//   POST { action: "start", targetType: "truck"|"warehouse", targetId }
//   POST { action: "scan", countId, code }
//   POST { action: "undo", countId, scanId }
//   POST { action: "finish", countId }
//   POST { action: "restore", countId, batteryId }

type Actor = {
  kind: "driver" | "staff";
  id: string;
  name: string;
  orgId: string | null;
  companyId: string | null;
  canRestore: boolean;
};

let ready: Promise<unknown> | null = null;
function ensureCountSchema(): Promise<unknown> {
  if (!ready) {
    ready = (async () => {
      await ensureStolenSchema();
      await sql`
        CREATE TABLE IF NOT EXISTS inventory_counts (
          id            TEXT PRIMARY KEY,
          org_id        TEXT,
          company_id    TEXT,
          target_type   TEXT NOT NULL,
          target_id     TEXT NOT NULL,
          target_label  TEXT NOT NULL,
          started_by_type TEXT,
          started_by_id TEXT,
          started_by    TEXT,
          started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
          finished_at   TIMESTAMPTZ,
          summary       JSONB
        )`;
      await sql`
        CREATE TABLE IF NOT EXISTS inventory_count_scans (
          id          TEXT PRIMARY KEY,
          count_id    TEXT NOT NULL,
          battery_id  TEXT,
          barcode     TEXT NOT NULL,
          scanned_code TEXT,
          result      TEXT NOT NULL,
          detail      TEXT,
          scanned_by  TEXT,
          scanned_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
          restored_at TIMESTAMPTZ,
          restored_by TEXT
        )`;
      await sql`CREATE INDEX IF NOT EXISTS inventory_count_scans_count_idx ON inventory_count_scans (count_id, scanned_at)`;
    })().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

async function getActor(req: NextRequest): Promise<Actor | null> {
  const ctx = await getDriverContext(req);
  if (ctx) {
    return {
      kind: "driver",
      id: ctx.driverId,
      name: ctx.name || "driver",
      orgId: ctx.orgId,
      companyId: ctx.companyId,
      canRestore: false,
    };
  }
  const user = await getCurrentUser();
  if (!user || !user.orgId) return null;
  const { rows } = await sql`SELECT COALESCE(name, email) AS name FROM users WHERE id = ${user.userId} LIMIT 1`.catch(
    () => ({ rows: [] as any[] })
  );
  return {
    kind: "staff",
    id: user.userId,
    name: rows[0]?.name || "staff",
    orgId: user.orgId,
    companyId: null,
    canRestore: user.role === "owner" || user.role === "manager",
  };
}

// Company scope: drivers see their own company; staff see every company in their org.
function scopeSql(a: Actor) {
  return a.kind === "driver"
    ? { companyId: a.companyId ?? "__none__", orgId: null as string | null }
    : { companyId: null as string | null, orgId: a.orgId };
}

async function loadCount(a: Actor, id: string) {
  const s = scopeSql(a);
  const { rows } = await sql`
    SELECT * FROM inventory_counts c
    WHERE c.id = ${id}
      AND ((${s.companyId}::text IS NOT NULL AND c.company_id = ${s.companyId}::text)
        OR (${s.companyId}::text IS NULL AND c.org_id = ${s.orgId}::text))
    LIMIT 1`;
  return rows[0] || null;
}

async function comparison(count: any) {
  const isTruck = count.target_type === "truck";
  // Expected: everything the system places here, INCLUDING stolen-flagged rows,
  // so a stolen battery that is still recorded here and is found shows as
  // "flagged stolen, found" rather than "unexpected".
  const { rows: expected } = isTruck
    ? await sql`
        SELECT b.id, b.barcode, b.status::text AS status, b.stolen_at, COALESCE(bm.code, bt.code, '') AS size
        FROM batteries b
        LEFT JOIN battery_models bm ON bm.id = b.battery_model_id
        LEFT JOIN battery_types bt ON bt.id = b.battery_type_id
        WHERE b.status = 'on_truck' AND b.truck_id = ${count.target_id}
        ORDER BY b.barcode`
    : await sql`
        SELECT b.id, b.barcode, b.status::text AS status, b.stolen_at, COALESCE(bm.code, bt.code, '') AS size
        FROM batteries b
        LEFT JOIN battery_models bm ON bm.id = b.battery_model_id
        LEFT JOIN battery_types bt ON bt.id = b.battery_type_id
        WHERE b.status = 'in_warehouse' AND b.location_id = ${count.target_id}
        ORDER BY b.barcode`;
  const { rows: scans } = await sql`
    SELECT s.*, b.status::text AS status, b.stolen_at, b.truck_id, t.truck_number, l.name AS location_name,
           COALESCE(bm.code, bt.code, '') AS size
    FROM inventory_count_scans s
    LEFT JOIN batteries b ON b.id = s.battery_id
    LEFT JOIN trucks t ON t.id = b.truck_id
    LEFT JOIN locations l ON l.id = b.location_id
    LEFT JOIN battery_models bm ON bm.id = b.battery_model_id
    LEFT JOIN battery_types bt ON bt.id = b.battery_type_id
    WHERE s.count_id = ${count.id}
    ORDER BY s.scanned_at`;
  const scannedIds = new Set(scans.filter((s) => s.battery_id).map((s) => String(s.battery_id)));
  const expIds = new Set(expected.map((e) => String(e.id)));

  const matched: any[] = [];
  const stolenFound: any[] = [];
  const unexpected: any[] = [];
  const unknown: any[] = [];
  for (const s of scans) {
    const row = {
      scanId: s.id,
      batteryId: s.battery_id,
      barcode: s.barcode,
      size: s.size,
      status: s.status,
      systemLocation:
        s.status === "on_truck" ? `Truck ${s.truck_number ?? "?"}` : s.status === "in_warehouse" ? `Warehouse ${s.location_name ?? ""}`.trim() : s.status,
      scannedAt: s.scanned_at,
      restoredAt: s.restored_at,
      restoredBy: s.restored_by,
    };
    if (!s.battery_id) unknown.push(row);
    else if (s.stolen_at) stolenFound.push({ ...row, restored: false });
    else if (s.restored_at) stolenFound.push({ ...row, restored: true });
    else if (expIds.has(String(s.battery_id))) matched.push(row);
    else unexpected.push(row);
  }
  const missing = expected
    .filter((e) => !scannedIds.has(String(e.id)))
    .map((e) => ({ batteryId: e.id, barcode: e.barcode, size: e.size, stolenFlagged: Boolean(e.stolen_at) }));
  return {
    expectedCount: expected.length,
    expectedAvailable: expected.filter((e) => !e.stolen_at).length,
    expectedStolenFlagged: expected.filter((e) => e.stolen_at).length,
    scannedCount: scans.length,
    matched,
    missing,
    unexpected,
    stolenFound,
    unknown,
  };
}

export async function GET(req: NextRequest) {
  const a = await getActor(req);
  if (!a) return NextResponse.json({ success: false, error: "Not signed in." }, { status: 401 });
  try {
    await ensureCountSchema();
    const id = req.nextUrl.searchParams.get("id");
    if (id) {
      const count = await loadCount(a, id);
      if (!count) return NextResponse.json({ success: false, error: "Count not found." }, { status: 404 });
      return NextResponse.json({ success: true, count, canRestore: a.canRestore, comparison: await comparison(count) });
    }
    const s = scopeSql(a);
    const { rows: trucks } = await sql`
      SELECT t.id, t.truck_number, t.company_id
      FROM trucks t JOIN companies c ON c.id = t.company_id
      WHERE t.active = TRUE
        AND ((${s.companyId}::text IS NOT NULL AND t.company_id = ${s.companyId}::text)
          OR (${s.companyId}::text IS NULL AND c.org_id = ${s.orgId}::text))
      ORDER BY t.truck_number`;
    const { rows: locations } = await sql`
      SELECT l.id, l.name, l.company_id
      FROM locations l JOIN companies c ON c.id = l.company_id
      WHERE l.active = TRUE
        AND ((${s.companyId}::text IS NOT NULL AND l.company_id = ${s.companyId}::text)
          OR (${s.companyId}::text IS NULL AND c.org_id = ${s.orgId}::text))
      ORDER BY l.name`;
    const { rows: recent } = await sql`
      SELECT id, target_type, target_label, started_by, started_at, finished_at, summary
      FROM inventory_counts c
      WHERE ((${s.companyId}::text IS NOT NULL AND c.company_id = ${s.companyId}::text)
        OR (${s.companyId}::text IS NULL AND c.org_id = ${s.orgId}::text))
      ORDER BY started_at DESC LIMIT 20`;
    return NextResponse.json({
      success: true,
      actor: { kind: a.kind, name: a.name },
      canRestore: a.canRestore,
      trucks,
      locations,
      recent,
    });
  } catch (err: unknown) {
    console.error("[count]", err);
    return NextResponse.json({ success: false, error: err instanceof Error ? err.message : "Failed" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const a = await getActor(req);
  if (!a) return NextResponse.json({ success: false, error: "Not signed in." }, { status: 401 });
  try {
    await ensureCountSchema();
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "");
    const s = scopeSql(a);

    if (action === "start") {
      const targetType = String(body?.targetType || "");
      const targetId = String(body?.targetId || "");
      if ((targetType !== "truck" && targetType !== "warehouse") || !targetId) {
        return NextResponse.json({ success: false, error: "Pick a truck or the warehouse." }, { status: 400 });
      }
      let target: any;
      if (targetType === "truck") {
        const { rows } = await sql`
          SELECT t.id, t.truck_number AS label, t.company_id, c.org_id
          FROM trucks t JOIN companies c ON c.id = t.company_id
          WHERE t.id = ${targetId}
            AND ((${s.companyId}::text IS NOT NULL AND t.company_id = ${s.companyId}::text)
              OR (${s.companyId}::text IS NULL AND c.org_id = ${s.orgId}::text)) LIMIT 1`;
        target = rows[0];
      } else {
        const { rows } = await sql`
          SELECT l.id, l.name AS label, l.company_id, c.org_id
          FROM locations l JOIN companies c ON c.id = l.company_id
          WHERE l.id = ${targetId}
            AND ((${s.companyId}::text IS NOT NULL AND l.company_id = ${s.companyId}::text)
              OR (${s.companyId}::text IS NULL AND c.org_id = ${s.orgId}::text)) LIMIT 1`;
        target = rows[0];
      }
      if (!target) return NextResponse.json({ success: false, error: "Target not found." }, { status: 404 });
      const id = crypto.randomUUID();
      const label = targetType === "truck" ? `Truck ${target.label}` : `Warehouse ${target.label}`;
      await sql`
        INSERT INTO inventory_counts (id, org_id, company_id, target_type, target_id, target_label, started_by_type, started_by_id, started_by)
        VALUES (${id}, ${target.org_id ?? a.orgId}, ${target.company_id}, ${targetType}, ${targetId}, ${label},
                ${a.kind}, ${a.id}, ${a.name})`;
      const count = await loadCount(a, id);
      return NextResponse.json({ success: true, count, canRestore: a.canRestore, comparison: await comparison(count) });
    }

    const countId = String(body?.countId || "");
    const count = countId ? await loadCount(a, countId) : null;
    if (!count) return NextResponse.json({ success: false, error: "Count not found." }, { status: 404 });

    if (action === "scan") {
      const code = normalizeScanText(String(body?.code || "")).toUpperCase();
      if (!code) return NextResponse.json({ success: false, error: "No code." }, { status: 400 });
      if (/^DG-TRUCK/i.test(code)) {
        return NextResponse.json({ success: false, error: "That is a truck label, not a battery." }, { status: 400 });
      }
      const { rows } = await sql`
        SELECT b.id, b.barcode, b.status::text AS status, b.stolen_at, b.truck_id, t.truck_number, b.location_id, l.name AS location_name
        FROM batteries b
        JOIN companies c ON c.id = b.company_id
        LEFT JOIN trucks t ON t.id = b.truck_id
        LEFT JOIN locations l ON l.id = b.location_id
        WHERE (UPPER(b.barcode) = ${code} OR UPPER(COALESCE(b.serial_number, '')) = ${code})
          AND c.org_id = ${count.org_id}
        ORDER BY (b.stolen_at IS NOT NULL) DESC
        LIMIT 1`;
      const b = rows[0];
      if (b) {
        const { rows: dup } = await sql`SELECT id FROM inventory_count_scans WHERE count_id = ${count.id} AND battery_id = ${b.id} LIMIT 1`;
        if (dup[0]) {
          return NextResponse.json({
            success: true,
            duplicate: true,
            scan: { barcode: b.barcode, result: "duplicate", message: `${b.barcode} was already scanned in this count.` },
            comparison: await comparison(count),
          });
        }
      } else {
        const { rows: dup } = await sql`SELECT id FROM inventory_count_scans WHERE count_id = ${count.id} AND battery_id IS NULL AND barcode = ${code} LIMIT 1`;
        if (dup[0]) {
          return NextResponse.json({
            success: true,
            duplicate: true,
            scan: { barcode: code, result: "duplicate", message: `${code} was already scanned in this count.` },
            comparison: await comparison(count),
          });
        }
      }
      let result = "unknown";
      let message = `${code}: not found in Battery City.`;
      let where = "";
      if (b) {
        where =
          b.status === "on_truck"
            ? `Truck ${b.truck_number ?? "?"}`
            : b.status === "in_warehouse"
              ? `Warehouse ${b.location_name ?? ""}`.trim()
              : String(b.status).replace("_", " ");
        const here =
          (count.target_type === "truck" && b.status === "on_truck" && b.truck_id === count.target_id) ||
          (count.target_type === "warehouse" && b.status === "in_warehouse" && b.location_id === count.target_id);
        if (b.stolen_at) {
          result = "stolen_found";
          message = `${b.barcode}: flagged stolen, found: restore? (system has it at ${where})`;
        } else if (here) {
          result = "matched";
          message = `${b.barcode}: matches ${count.target_label}.`;
        } else {
          result = "unexpected";
          message = `${b.barcode}: unexpected here. System has it at ${where}.`;
        }
      }
      const scanId = crypto.randomUUID();
      await sql`
        INSERT INTO inventory_count_scans (id, count_id, battery_id, barcode, scanned_code, result, detail, scanned_by)
        VALUES (${scanId}, ${count.id}, ${b ? b.id : null}, ${b ? b.barcode : code}, ${code}, ${result}, ${where || null}, ${a.name})`;
      // NOTE: deliberately no stolen alert and no email for count scans.
      return NextResponse.json({
        success: true,
        scan: {
          scanId,
          barcode: b ? b.barcode : code,
          batteryId: b ? b.id : null,
          result,
          message,
          status: b ? b.status : null,
          canRestore: Boolean(b && b.stolen_at && a.canRestore && (b.status === "on_truck" || b.status === "in_warehouse")),
        },
        comparison: await comparison(count),
      });
    }

    if (action === "undo") {
      const scanId = String(body?.scanId || "");
      await sql`DELETE FROM inventory_count_scans WHERE id = ${scanId} AND count_id = ${count.id} AND restored_at IS NULL`;
      return NextResponse.json({ success: true, comparison: await comparison(count) });
    }

    if (action === "finish") {
      const cmp = await comparison(count);
      const summary = {
        expected: cmp.expectedCount,
        scanned: cmp.scannedCount,
        matched: cmp.matched.length,
        missing: cmp.missing.length,
        unexpected: cmp.unexpected.length,
        stolenFound: cmp.stolenFound.length,
        unknown: cmp.unknown.length,
      };
      await sql`UPDATE inventory_counts SET finished_at = COALESCE(finished_at, now()), summary = ${JSON.stringify(summary)}::jsonb WHERE id = ${count.id}`;
      await logAudit({
        action: "inventory.count.finish",
        actorType: a.kind === "driver" ? "driver" : "user",
        actorId: a.id,
        actorName: a.name,
        orgId: count.org_id,
        companyId: count.company_id,
        entityType: "inventory_count",
        entityId: count.id,
        details: { target: count.target_label, ...summary },
        req,
      });
      const fresh = await loadCount(a, count.id);
      return NextResponse.json({ success: true, count: fresh, comparison: cmp, summary });
    }

    if (action === "restore") {
      if (!a.canRestore) {
        return NextResponse.json(
          { success: false, error: "Only an owner or manager can restore a stolen-flagged battery. Ask Chris or the office." },
          { status: 403 }
        );
      }
      const batteryId = String(body?.batteryId || "");
      const { rows: sc } = await sql`SELECT id FROM inventory_count_scans WHERE count_id = ${count.id} AND battery_id = ${batteryId} LIMIT 1`;
      if (!sc[0]) return NextResponse.json({ success: false, error: "That battery was not scanned in this count." }, { status: 400 });
      const { rows: br } = await sql`
        SELECT b.id, b.barcode, b.status::text AS status, b.stolen_at, b.truck_id, t.truck_number, b.location_id
        FROM batteries b JOIN companies c ON c.id = b.company_id
        LEFT JOIN trucks t ON t.id = b.truck_id
        WHERE b.id = ${batteryId} AND c.org_id = ${count.org_id} LIMIT 1`;
      const b = br[0];
      if (!b) return NextResponse.json({ success: false, error: "Battery not found." }, { status: 404 });
      if (!b.stolen_at) return NextResponse.json({ success: false, error: `${b.barcode} is not flagged stolen.` }, { status: 409 });
      if (b.status !== "on_truck" && b.status !== "in_warehouse") {
        return NextResponse.json(
          {
            success: false,
            error: `${b.barcode} is recorded as ${String(b.status).replace("_", " ")}, not in stock. It was not restored; review its sale history first.`,
          },
          { status: 409 }
        );
      }
      const fromTruck = b.status === "on_truck" ? b.truck_id : null;
      let note: string;
      if (count.target_type === "truck") {
        await sql`
          UPDATE batteries SET stolen_at = NULL, stolen_incident_date = NULL, stolen_note = NULL, stolen_marked_by = NULL,
            status = 'on_truck', truck_id = ${count.target_id}, current_truck_id = ${count.target_id}
          WHERE id = ${b.id} AND stolen_at IS NOT NULL`;
        note = `Restored from stolen flag during scan count of ${count.target_label} by ${a.name}`;
        await sql`
          INSERT INTO battery_movements
            (id, battery_id, from_status, to_status, from_truck_id, to_truck_id, from_location_id, to_location_id, recorded_by_id, approval_status, approved_at, notes)
          VALUES
            (${crypto.randomUUID()}, ${b.id}, ${b.status}, 'on_truck', ${fromTruck}, ${count.target_id}, ${b.location_id}, ${b.location_id}, ${a.id}, 'approved', now(), ${note})`;
      } else {
        await sql`
          UPDATE batteries SET stolen_at = NULL, stolen_incident_date = NULL, stolen_note = NULL, stolen_marked_by = NULL,
            status = 'in_warehouse', truck_id = NULL, current_truck_id = NULL, location_id = ${count.target_id}
          WHERE id = ${b.id} AND stolen_at IS NOT NULL`;
        note = `Restored from stolen flag during scan count of ${count.target_label} by ${a.name}`;
        await sql`
          INSERT INTO battery_movements
            (id, battery_id, from_status, to_status, from_truck_id, to_truck_id, from_location_id, to_location_id, recorded_by_id, approval_status, approved_at, notes)
          VALUES
            (${crypto.randomUUID()}, ${b.id}, ${b.status}, 'in_warehouse', ${fromTruck}, NULL, ${b.location_id}, ${count.target_id}, ${a.id}, 'approved', now(), ${note})`;
      }
      await sql`UPDATE inventory_count_scans SET restored_at = now(), restored_by = ${a.name} WHERE id = ${sc[0].id}`;
      await logAudit({
        action: "battery.stolen.unmark",
        actorType: "user",
        actorId: a.id,
        actorName: a.name,
        orgId: count.org_id,
        companyId: count.company_id,
        entityType: "battery",
        entityId: b.id,
        details: {
          tags: [b.barcode],
          via: "scan count",
          countId: count.id,
          restoredTo: count.target_label,
          previousStatus: b.status,
          previousTruck: b.truck_number ?? null,
        },
        req,
      });
      return NextResponse.json({
        success: true,
        message: `${b.barcode} restored and returned to ${count.target_label}.`,
        comparison: await comparison(count),
      });
    }

    return NextResponse.json({ success: false, error: "Unknown action." }, { status: 400 });
  } catch (err: unknown) {
    console.error("[count]", err);
    return NextResponse.json({ success: false, error: err instanceof Error ? err.message : "Failed" }, { status: 500 });
  }
}

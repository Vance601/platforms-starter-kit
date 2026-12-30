import { NextRequest, NextResponse } from "next/server";
import { sql } from "@vercel/postgres";
import { getCurrentUser } from "@/lib/current-user";
import { logAudit } from "@/lib/audit";
import { ensureStolenSchema, parseTagList } from "@/lib/stolen";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Admin: list stolen batteries + stolen-scan alerts, and mark/unmark batteries
// as stolen by pasting tag IDs.
//
// Auth: owner/manager session, OR Authorization: Bearer <CRON_SECRET> together
// with ?org=<org slug> (used for scripted cleanups).
//
//   GET                                   -> { stolen: [...], alerts: [...], counts }
//   POST { action: "mark"|"unmark", tags, incidentDate?, note?, dryRun? }
//   POST { action: "ack", alertId }

type Auth =
  | { ok: true; orgId: string; actorId: string | null; actorName: string }
  | { ok: false; res: NextResponse };

async function authorize(req: NextRequest): Promise<Auth> {
  const secret = (process.env.CRON_SECRET || "").trim();
  const auth = (req.headers.get("authorization") || "").trim();
  if (secret && auth === `Bearer ${secret}`) {
    const slug = (req.nextUrl.searchParams.get("org") || "").trim().toLowerCase();
    if (!slug) {
      return { ok: false, res: NextResponse.json({ success: false, error: "org is required." }, { status: 400 }) };
    }
    const { rows } = await sql`SELECT id FROM organizations WHERE lower(slug) = ${slug} LIMIT 1`;
    if (!rows[0]) return { ok: false, res: NextResponse.json({ success: false, error: "Unknown org." }, { status: 404 }) };
    return { ok: true, orgId: String(rows[0].id), actorId: null, actorName: "system (script)" };
  }
  const user = await getCurrentUser();
  if (!user) return { ok: false, res: NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 }) };
  if (user.role !== "owner" && user.role !== "manager") {
    return { ok: false, res: NextResponse.json({ success: false, error: "Not authorized" }, { status: 403 }) };
  }
  if (!user.orgId) return { ok: false, res: NextResponse.json({ success: false, error: "No organization." }, { status: 403 }) };
  const { rows } = await sql`SELECT COALESCE(name, email) AS name FROM users WHERE id = ${user.userId} LIMIT 1`.catch(() => ({ rows: [] as any[] }));
  return { ok: true, orgId: user.orgId, actorId: user.userId, actorName: rows[0]?.name || "staff" };
}

export async function GET(req: NextRequest) {
  const a = await authorize(req);
  if (!a.ok) return a.res;
  try {
    await ensureStolenSchema();
    const { rows: stolen } = await sql`
      SELECT b.id, b.barcode, b.status::text AS status, b.stolen_at, b.stolen_incident_date::text AS stolen_incident_date,
             b.stolen_note, b.stolen_marked_by, t.truck_number, l.name AS location_name,
             COALESCE(bm.code, bt.code, '') AS model_code,
             (b.status::text IN ('in_warehouse', 'on_truck')) AS was_in_stock
      FROM batteries b
      JOIN companies c ON c.id = b.company_id
      LEFT JOIN trucks t ON t.id = b.truck_id
      LEFT JOIN locations l ON l.id = b.location_id
      LEFT JOIN battery_models bm ON bm.id = b.battery_model_id
      LEFT JOIN battery_types bt ON bt.id = b.battery_type_id
      WHERE c.org_id = ${a.orgId} AND b.stolen_at IS NOT NULL
      ORDER BY b.stolen_at DESC, b.barcode`;
    const { rows: alerts } = await sql`
      SELECT id, barcode, flow, blocked, actor_type, actor_name, driver_name, truck_number, call_number,
             location_name, is_test, email_status, occurred_at, acknowledged_at, acknowledged_by
      FROM stolen_scan_alerts
      WHERE org_id = ${a.orgId}
      ORDER BY occurred_at DESC
      LIMIT 200`;
    return NextResponse.json({
      success: true,
      stolen,
      alerts,
      counts: {
        stolen: stolen.length,
        stolenStillInStockStatus: stolen.filter((s) => s.was_in_stock).length,
        openAlerts: alerts.filter((x) => !x.acknowledged_at).length,
      },
    });
  } catch (err: unknown) {
    return NextResponse.json({ success: false, error: err instanceof Error ? err.message : "Failed" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const a = await authorize(req);
  if (!a.ok) return a.res;
  try {
    await ensureStolenSchema();
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "");

    if (action === "ack") {
      const alertId = String(body?.alertId || "");
      if (!alertId) return NextResponse.json({ success: false, error: "alertId required" }, { status: 400 });
      await sql`UPDATE stolen_scan_alerts SET acknowledged_at = now(), acknowledged_by = ${a.actorName}
                WHERE id = ${alertId} AND org_id = ${a.orgId}`;
      return NextResponse.json({ success: true });
    }

    if (action !== "mark" && action !== "unmark") {
      return NextResponse.json({ success: false, error: "action must be mark, unmark or ack." }, { status: 400 });
    }
    const tags = parseTagList(body?.tags);
    if (!tags.length) return NextResponse.json({ success: false, error: "Paste at least one tag ID." }, { status: 400 });
    if (tags.length > 1000) return NextResponse.json({ success: false, error: "Too many tags at once (max 1000)." }, { status: 400 });
    const incidentDate = body?.incidentDate ? String(body.incidentDate).slice(0, 10) : null;
    if (incidentDate && !/^\d{4}-\d{2}-\d{2}$/.test(incidentDate)) {
      return NextResponse.json({ success: false, error: "incidentDate must be YYYY-MM-DD." }, { status: 400 });
    }
    const note = body?.note ? String(body.note).slice(0, 500) : null;
    const dryRun = body?.dryRun === true;
    // Optional safety: only touch tags whose barcode is in this allow-list.
    const tagJson = JSON.stringify(tags);

    const { rows: found } = await sql`
      SELECT b.id, UPPER(b.barcode) AS barcode, b.status::text AS status, b.stolen_at, t.truck_number
      FROM batteries b
      JOIN companies c ON c.id = b.company_id
      LEFT JOIN trucks t ON t.id = b.truck_id
      WHERE c.org_id = ${a.orgId}
        AND UPPER(b.barcode) IN (SELECT jsonb_array_elements_text(${tagJson}::jsonb))`;
    const byTag = new Map(found.map((r) => [String(r.barcode), r]));
    const notFound = tags.filter((t) => !byTag.has(t));
    const already = found.filter((r) => (action === "mark" ? r.stolen_at : !r.stolen_at)).map((r) => String(r.barcode));
    const toChange = found.filter((r) => (action === "mark" ? !r.stolen_at : r.stolen_at));

    if (!dryRun && toChange.length) {
      const ids = JSON.stringify(toChange.map((r) => String(r.id)));
      if (action === "mark") {
        await sql`
          UPDATE batteries
          SET stolen_at = now(), stolen_incident_date = ${incidentDate}::date, stolen_note = ${note},
              stolen_marked_by = ${a.actorName}
          WHERE id IN (SELECT jsonb_array_elements_text(${ids}::jsonb)) AND stolen_at IS NULL`;
      } else {
        await sql`
          UPDATE batteries
          SET stolen_at = NULL, stolen_incident_date = NULL, stolen_note = NULL, stolen_marked_by = NULL
          WHERE id IN (SELECT jsonb_array_elements_text(${ids}::jsonb)) AND stolen_at IS NOT NULL`;
      }
      await logAudit({
        action: action === "mark" ? "battery.stolen.mark" : "battery.stolen.unmark",
        actorType: a.actorId ? "user" : "system",
        actorId: a.actorId,
        actorName: a.actorName,
        orgId: a.orgId,
        entityType: "battery",
        details: { tags: toChange.map((r) => String(r.barcode)), incidentDate, note },
        req,
      });
    }

    return NextResponse.json({
      success: true,
      action,
      dryRun,
      requested: tags.length,
      changed: toChange.map((r) => ({
        barcode: r.barcode,
        status: r.status,
        truck: r.truck_number,
        countedInStock: r.status === "in_warehouse" || r.status === "on_truck",
      })),
      already,
      notFound,
    });
  } catch (err: unknown) {
    return NextResponse.json({ success: false, error: err instanceof Error ? err.message : "Failed" }, { status: 500 });
  }
}

// Stolen-battery flag.
//
// A stolen battery keeps its row and its normal status (so scans can still look
// it up and its history stays intact) but gets stolen_at set. Anything that
// counts or offers available stock (warehouse or on a truck) skips rows where
// stolen_at IS NOT NULL. Every attempt to scan, sell, load or move a stolen
// battery is written to stolen_scan_alerts, which management sees on the
// dashboard and the Alerts page, and org owners/managers are emailed when
// email is configured.
import { sql } from "@vercel/postgres";
import { normalizeScanText } from "@/lib/scan-code";
import { isDemoOrg } from "@/lib/demo";

let ready: Promise<unknown> | null = null;

export function ensureStolenSchema(): Promise<unknown> {
  if (!ready) {
    ready = (async () => {
      await sql`ALTER TABLE batteries ADD COLUMN IF NOT EXISTS stolen_at TIMESTAMPTZ`;
      await sql`ALTER TABLE batteries ADD COLUMN IF NOT EXISTS stolen_incident_date DATE`;
      await sql`ALTER TABLE batteries ADD COLUMN IF NOT EXISTS stolen_note TEXT`;
      await sql`ALTER TABLE batteries ADD COLUMN IF NOT EXISTS stolen_marked_by TEXT`;
      await sql`
        CREATE TABLE IF NOT EXISTS stolen_scan_alerts (
          id            TEXT PRIMARY KEY,
          org_id        TEXT,
          company_id    TEXT,
          battery_id    TEXT NOT NULL,
          barcode       TEXT NOT NULL,
          flow          TEXT,
          blocked       BOOLEAN NOT NULL DEFAULT TRUE,
          actor_type    TEXT,
          actor_id      TEXT,
          actor_name    TEXT,
          driver_id     TEXT,
          driver_name   TEXT,
          truck_id      TEXT,
          truck_number  TEXT,
          call_number   TEXT,
          location_name TEXT,
          scanned_code  TEXT,
          is_test       BOOLEAN NOT NULL DEFAULT FALSE,
          email_status  TEXT,
          occurred_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
          acknowledged_at TIMESTAMPTZ,
          acknowledged_by TEXT
        )`;
      await sql`CREATE INDEX IF NOT EXISTS stolen_scan_alerts_org_time_idx ON stolen_scan_alerts (org_id, occurred_at DESC)`;
    })().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

export const STOLEN_DRIVER_MESSAGE =
  "STOLEN BATTERY. This battery was reported stolen. Do not sell, load or move it. Set it aside and tell the office. Management has been notified.";

export type StolenBattery = {
  id: string;
  barcode: string;
  status: string;
  company_id: string;
  org_id: string | null;
  truck_id: string | null;
  truck_number: string | null;
  location_name: string | null;
  stolen_at: string;
  stolen_incident_date: string | null;
  stolen_note: string | null;
};

/** Look up a battery by id or by scanned barcode/serial within an org or company. */
export async function findStolenBattery(opts: {
  batteryId?: string | null;
  code?: string | null;
  orgId?: string | null;
  companyId?: string | null;
}): Promise<{ found: boolean; stolen: StolenBattery | null; batteryId: string | null; barcode: string | null }> {
  await ensureStolenSchema();
  const id = (opts.batteryId || "").trim();
  const code = normalizeScanText(opts.code || "").toUpperCase();
  if (!id && !code) return { found: false, stolen: null, batteryId: null, barcode: null };
  const orgId = opts.orgId ?? null;
  const companyId = opts.companyId ?? null;
  const { rows } = await sql`
    SELECT b.id, b.barcode, b.status::text AS status, b.company_id, c.org_id,
           b.truck_id, t.truck_number, l.name AS location_name,
           b.stolen_at, b.stolen_incident_date::text AS stolen_incident_date, b.stolen_note
    FROM batteries b
    JOIN companies c ON c.id = b.company_id
    LEFT JOIN trucks t ON t.id = b.truck_id
    LEFT JOIN locations l ON l.id = b.location_id
    WHERE ((${id} <> '' AND b.id = ${id})
           OR (${id} = '' AND (UPPER(b.barcode) = ${code} OR UPPER(COALESCE(b.serial_number, '')) = ${code})))
      AND (${companyId}::text IS NULL OR b.company_id = ${companyId}::text)
      AND (${orgId}::text IS NULL OR c.org_id = ${orgId}::text)
    ORDER BY (b.stolen_at IS NOT NULL) DESC
    LIMIT 1`;
  const r = rows[0];
  if (!r) return { found: false, stolen: null, batteryId: null, barcode: null };
  const stolen = r.stolen_at
    ? ({
        id: String(r.id),
        barcode: String(r.barcode),
        status: String(r.status),
        company_id: String(r.company_id),
        org_id: r.org_id == null ? null : String(r.org_id),
        truck_id: r.truck_id == null ? null : String(r.truck_id),
        truck_number: r.truck_number == null ? null : String(r.truck_number),
        location_name: r.location_name == null ? null : String(r.location_name),
        stolen_at: new Date(r.stolen_at as string).toISOString(),
        stolen_incident_date: r.stolen_incident_date == null ? null : String(r.stolen_incident_date),
        stolen_note: r.stolen_note == null ? null : String(r.stolen_note),
      } as StolenBattery)
    : null;
  return { found: true, stolen, batteryId: String(r.id), barcode: String(r.barcode) };
}

export type StolenActor = {
  type: "driver" | "staff" | "system";
  id?: string | null;
  name?: string | null;
  orgId?: string | null;
  companyId?: string | null;
  truckId?: string | null;
};

/** Record an attempted scan/sale/move of a stolen battery and notify management. */
export async function recordStolenScan(opts: {
  battery: StolenBattery;
  actor: StolenActor;
  flow: string;
  callNumber?: string | null;
  scannedCode?: string | null;
  blocked?: boolean;
}): Promise<string | null> {
  try {
    await ensureStolenSchema();
    const b = opts.battery;
    const orgId = b.org_id ?? opts.actor.orgId ?? null;
    let truckId = b.truck_id ?? opts.actor.truckId ?? null;
    let truckNumber = b.truck_number ?? null;
    const driverId = opts.actor.type === "driver" ? opts.actor.id ?? null : null;
    if (!truckNumber && driverId) {
      const { rows } = await sql`SELECT id, truck_number FROM trucks WHERE current_driver_id = ${driverId} LIMIT 1`;
      if (rows[0]) {
        truckId = truckId ?? String(rows[0].id);
        truckNumber = rows[0].truck_number == null ? null : String(rows[0].truck_number);
      }
    }
    if (!truckNumber && truckId) {
      const { rows } = await sql`SELECT truck_number FROM trucks WHERE id = ${truckId} LIMIT 1`;
      truckNumber = rows[0]?.truck_number == null ? null : String(rows[0].truck_number);
    }
    const isTest =
      /test-bot/i.test(opts.actor.name || "") || (orgId ? await isDemoOrg(orgId).catch(() => false) : false);
    const id = crypto.randomUUID();
    const call = (opts.callNumber || "").trim() || null;
    await sql`
      INSERT INTO stolen_scan_alerts
        (id, org_id, company_id, battery_id, barcode, flow, blocked, actor_type, actor_id, actor_name,
         driver_id, driver_name, truck_id, truck_number, call_number, location_name, scanned_code, is_test)
      VALUES
        (${id}, ${orgId}, ${b.company_id}, ${b.id}, ${b.barcode}, ${opts.flow}, ${opts.blocked !== false},
         ${opts.actor.type}, ${opts.actor.id ?? null}, ${opts.actor.name ?? null},
         ${driverId}, ${opts.actor.type === "driver" ? opts.actor.name ?? null : null},
         ${truckId}, ${truckNumber},
         ${call}, ${b.location_name},
         ${opts.scannedCode ?? null}, ${isTest})`;
    const emailStatus = await notifyStolenScan({
      orgId,
      isTest,
      barcode: b.barcode,
      flow: opts.flow,
      actorName: opts.actor.name ?? null,
      truckNumber,
      callNumber: call,
      locationName: b.location_name,
      incidentDate: b.stolen_incident_date,
      note: b.stolen_note,
    });
    await sql`UPDATE stolen_scan_alerts SET email_status = ${emailStatus} WHERE id = ${id}`.catch(() => {});
    return id;
  } catch (e) {
    console.error("[stolen] failed to record stolen scan alert", e);
    return null;
  }
}

async function notifyStolenScan(a: {
  orgId: string | null;
  isTest: boolean;
  barcode: string;
  flow: string;
  actorName: string | null;
  truckNumber: string | null;
  callNumber: string | null;
  locationName: string | null;
  incidentDate: string | null;
  note: string | null;
}): Promise<string> {
  const key = process.env.RESEND_API_KEY;
  if (a.isTest) return "skipped (test/demo)";
  if (!key) return "email not configured";
  if (!a.orgId) return "no org";
  try {
    const { rows } = await sql`
      SELECT DISTINCT email FROM users
      WHERE org_id = ${a.orgId} AND role::text IN ('owner', 'admin', 'manager')
        AND COALESCE(status::text, 'active') = 'active' AND email IS NOT NULL`;
    const to = rows.map((r) => String(r.email)).filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
    if (!to.length) return "no admin emails";
    const when = new Date().toLocaleString("en-US", { timeZone: "America/Phoenix" }) + " MST";
    const lines = [
      "A battery reported STOLEN was scanned in Battery City.",
      "",
      `Tag: ${a.barcode}`,
      `Scanned by: ${a.actorName || "unknown"}`,
      `Truck: ${a.truckNumber || "-"}`,
      `Call number: ${a.callNumber || "-"}`,
      `Screen: ${a.flow}`,
      `Location: ${a.locationName || "-"}`,
      `Time: ${when}`,
      `Stolen incident: ${a.incidentDate || "-"}${a.note ? " (" + a.note + ")" : ""}`,
      "",
      "The sale or move was blocked. See the alert list: https://www.battery-city.com/admin/stolen",
    ];
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM || "Battery City <no-reply@battery-city.com>",
        to,
        subject: `STOLEN battery scanned: ${a.barcode}`,
        text: lines.join("\n"),
      }),
    });
    return resp.ok ? `sent to ${to.length} admin(s)` : `email failed (${resp.status})`;
  } catch (e) {
    console.error("[stolen] email failed", e);
    return "email error";
  }
}

/**
 * Guard for write routes. If the battery is stolen, logs the alert and returns
 * the JSON body + status the route should send back. Returns null otherwise.
 */
export async function stolenBlockForBatteryId(
  batteryId: string | null | undefined,
  actor: StolenActor,
  flow: string,
  callNumber?: string | null,
): Promise<{ body: Record<string, unknown>; status: number } | null> {
  if (!batteryId) return null;
  try {
    const hit = await findStolenBattery({ batteryId, orgId: actor.orgId ?? null });
    if (!hit.stolen) return null;
    await recordStolenScan({ battery: hit.stolen, actor, flow, callNumber });
    return {
      status: 409,
      body: {
        success: false,
        stolen: true,
        barcode: hit.stolen.barcode,
        error: STOLEN_DRIVER_MESSAGE,
      },
    };
  } catch (e) {
    console.error("[stolen] guard failed", e);
    return null;
  }
}

/** Split a pasted list of tags (newlines, commas, spaces, semicolons). */
export function parseTagList(input: unknown): string[] {
  const raw = Array.isArray(input) ? input.map(String).join("\n") : String(input ?? "");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[\s,;]+/)) {
    const t = normalizeScanText(part).toUpperCase();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

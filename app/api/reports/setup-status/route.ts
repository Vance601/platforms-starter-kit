import { NextRequest, NextResponse } from "next/server";
import { sql } from "@vercel/postgres";
import { getOrgSettings } from "@/lib/org-settings";
import { companyBarcodeCode } from "@/lib/barcode";
import { ensureDriverWarehouseFlag, truthyFlag } from "@/lib/driver-roles";
import { ensureAuditTable } from "@/lib/audit";
import { scryptSync, timingSafeEqual } from "crypto";
import { ensureStolenSchema } from "@/lib/stolen";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

// Go-live readiness for one organization, per company: locations, trucks,
// drivers, staff logins, barcode code and current stock. Used to confirm a
// new location (e.g. Tucson) is set up before its people start.
//
//   GET /api/reports/setup-status?org=<org slug | company slug | org id>
//   Authorization: Bearer <CRON_SECRET>   (same as /api/reports/daily-movements)
//
// SELECT-only. Never returns PINs, PIN hashes, passwords or password hashes -
// only whether a password is set.

// True when the stored PIN is still the seeded placeholder. Only this boolean
// ever leaves the server - never a PIN or a hash.
function isPlaceholderPin(stored: unknown): boolean {
  const [salt, hash] = String(stored || "").split(":");
  if (!salt || !hash) return false;
  try {
    const hashBuf = Buffer.from(hash, "hex");
    const testBuf = scryptSync("0000", salt, 64);
    return hashBuf.length === testBuf.length && timingSafeEqual(hashBuf, testBuf);
  } catch {
    return false;
  }
}

function cronAuthorized(req: NextRequest): boolean {
  const secret = (process.env.CRON_SECRET || "").trim();
  const auth = (req.headers.get("authorization") || "").trim();
  return !!secret && auth === `Bearer ${secret}`;
}

export async function GET(req: NextRequest) {
  if (!cronAuthorized(req)) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }
  const raw = (req.nextUrl.searchParams.get("org") || "").trim().toLowerCase();
  if (!raw) {
    return NextResponse.json({ success: false, error: "org is required." }, { status: 400 });
  }

  try {
    await ensureStolenSchema();
    const { rows: orgRows } = await sql`
      SELECT o.id, o.slug, o.name FROM organizations o
      WHERE lower(o.slug) = ${raw} OR o.id::text = ${raw}
         OR o.id IN (SELECT c.org_id FROM companies c WHERE lower(c.slug) = ${raw})
      ORDER BY (lower(o.slug) = ${raw}) DESC
      LIMIT 1;`;
    const org = orgRows[0];
    if (!org) {
      return NextResponse.json({ success: false, error: "Unknown org." }, { status: 404 });
    }
    const orgId = String(org.id);
    const settings = await getOrgSettings(orgId);
    await ensureDriverWarehouseFlag();

    const { rows: companies } = await sql`
      SELECT id, slug, name, active FROM companies WHERE org_id = ${orgId} ORDER BY name;`;
    const { rows: locations } = await sql`
      SELECT l.company_id, l.name, l.slug, l.city, l.state, l.active
      FROM locations l JOIN companies c ON c.id = l.company_id
      WHERE c.org_id = ${orgId} ORDER BY l.name;`;
    const { rows: trucks } = await sql`
      SELECT t.company_id, t.truck_number, t.active, d.name AS current_driver
      FROM trucks t JOIN companies c ON c.id = t.company_id
      LEFT JOIN drivers d ON d.id = t.current_driver_id
      WHERE c.org_id = ${orgId} ORDER BY t.truck_number;`;
    const { rows: drivers } = await sql`
      SELECT d.id::text AS id, d.company_id, d.name, d.active, COALESCE(d.is_warehouse, FALSE) AS is_warehouse,
             d.pin_hash
      FROM drivers d JOIN companies c ON c.id = d.company_id
      WHERE c.org_id = ${orgId} ORDER BY d.name;`;
    // Driver app sign-in activity from the audit log (timestamps and counts only).
    const loginByDriver = new Map<string, { last: string | null; first: string | null; n: number; failed: number }>();
    try {
      await ensureStolenSchema();
      await ensureAuditTable();
      const { rows: logins } = await sql`
        SELECT actor_id,
               MAX(occurred_at) FILTER (WHERE action = 'login.driver') AS last_login,
               MIN(occurred_at) FILTER (WHERE action = 'login.driver') AS first_login,
               COUNT(*) FILTER (WHERE action = 'login.driver')::int AS logins,
               COUNT(*) FILTER (WHERE action = 'login.driver_failed')::int AS failed
        FROM audit_log
        WHERE action IN ('login.driver', 'login.driver_failed') AND actor_id IS NOT NULL
        GROUP BY actor_id;`;
      for (const r of logins) {
        loginByDriver.set(String(r.actor_id), {
          last: r.last_login ? new Date(r.last_login).toISOString() : null,
          first: r.first_login ? new Date(r.first_login).toISOString() : null,
          n: Number(r.logins) || 0,
          failed: Number(r.failed) || 0,
        });
      }
    } catch {
      // audit table unavailable - login fields stay empty
    }
    const mustChange = new Map<string, boolean>();
    try {
      await ensureStolenSchema();
      const { rows: mc } = await sql`SELECT id::text AS id, COALESCE(must_change_pin, FALSE) AS m FROM drivers;`;
      for (const r of mc) mustChange.set(String(r.id), r.m === true);
    } catch {
      // column not added yet
    }
    const { rows: stock } = await sql`
      SELECT b.company_id, b.status::text AS status, COUNT(*)::int AS n
      FROM batteries b JOIN companies c ON c.id = b.company_id
      WHERE c.org_id = ${orgId} AND (b.status::text IN ('in_warehouse', 'on_truck') AND b.stolen_at IS NULL)
      GROUP BY b.company_id, b.status;`;
    const { rows: users } = await sql`
      SELECT name, email, role::text AS role, status::text AS status,
             (password_hash IS NOT NULL) AS has_password,
             COALESCE(must_change_password, FALSE) AS must_change_password
      FROM users
      WHERE org_id = ${orgId} AND status::text <> 'terminated'
      ORDER BY CASE role::text WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'manager' THEN 2 ELSE 3 END,
               lower(coalesce(name, email));`;

    const byCompany = companies.map((c) => {
      const id = c.id;
      const mine = <T extends { company_id: unknown }>(rows: T[]) => rows.filter((r) => r.company_id === id);
      const st = mine(stock);
      return {
        slug: c.slug,
        name: c.name,
        active: c.active,
        barcodeExample: `${settings.barcodePrefix}-${companyBarcodeCode(String(c.slug)) ?? "?"}-<model>-<YYYYMMDD>-<seq>`,
        locations: mine(locations).map((l) => ({ name: l.name, slug: l.slug, city: l.city, state: l.state, active: l.active })),
        trucks: mine(trucks).map((t) => ({ number: t.truck_number, active: t.active, currentDriver: t.current_driver ?? null })),
        drivers: mine(drivers).map((d) => {
          const lg = loginByDriver.get(String(d.id));
          return {
            name: d.name,
            active: d.active,
            warehouse: truthyFlag(d.is_warehouse),
            // booleans / timestamps only - never a PIN
            pinStillDefault: isPlaceholderPin(d.pin_hash),
            mustChangePin: mustChange.get(String(d.id)) === true,
            lastLoginAt: lg?.last ?? null,
            firstLoginAt: lg?.first ?? null,
            loginCount: lg?.n ?? 0,
            failedLoginCount: lg?.failed ?? 0,
          };
        }),
        stock: {
          inWarehouse: st.find((s) => s.status === "in_warehouse")?.n ?? 0,
          onTruck: st.find((s) => s.status === "on_truck")?.n ?? 0,
        },
      };
    });

    return NextResponse.json({
      success: true,
      org: { id: orgId, slug: org.slug, name: org.name },
      settings: { barcodePrefix: settings.barcodePrefix, timezone: settings.timezone },
      driverLoginUrl: `/d/${org.slug}/driver`,
      companies: byCompany,
      staff: users.map((u) => ({
        name: u.name,
        login: u.email,
        role: u.role,
        status: u.status,
        hasPassword: u.has_password === true,
        mustChangePassword: u.must_change_password === true,
      })),
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : "Unknown error" },
      { status: 500 },
    );
  }
}

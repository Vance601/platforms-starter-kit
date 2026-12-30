import { NextResponse } from "next/server";
import { sql } from "@vercel/postgres";
import { requireOrg } from "@/lib/require-org";
import { ensureStolenSchema } from "@/lib/stolen";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

// Live truck overview: each truck with its current driver, batteries on truck,
// and cores still owed by that driver. Cores are driver-based because drivers
// swap trucks daily — what matters is "is the driver currently here returning
// their cores?" rather than which truck the sale was made off of.
export async function GET() {
  try {
    await ensureStolenSchema();
    const g = await requireOrg();
    if (!g.ok) return g.response;
    const orgId = g.orgId;

    const { rows } = await sql`
      SELECT
        t.id,
        t.truck_number,
        t.year_model,
        t.vin_last5,
        t.active,
        c.name AS company_name,
        c.slug AS company_slug,
        d.id   AS current_driver_id,
        d.name AS current_driver_name,
        (
          SELECT COUNT(*)::int FROM batteries b
          WHERE b.current_truck_id = t.id AND b.status = 'on_truck' AND b.stolen_at IS NULL
        ) AS batteries_on_truck,
        CASE WHEN d.id IS NULL THEN 0 ELSE (
          SELECT COUNT(*)::int FROM core_returns cr
          WHERE cr.status = 'owed'
            AND cr.battery_id IN (
              SELECT bm.battery_id FROM battery_movements bm
              WHERE bm.driver_id = d.id AND bm.to_status = 'sold'
            )
        ) END AS owed_cores
      FROM trucks t
      LEFT JOIN companies c ON c.id = t.company_id
      LEFT JOIN drivers d   ON d.id = t.current_driver_id
      WHERE t.company_id IN (SELECT id FROM companies WHERE org_id = ${orgId})
      ORDER BY t.truck_number ASC;
    `;

    const { rows: breakdown } = await sql`
      SELECT
        b.current_truck_id AS truck_id,
        COALESCE(bm.code, 'Unknown') AS code,
        COUNT(*)::int AS n
      FROM batteries b
      LEFT JOIN battery_models bm ON bm.id = b.battery_model_id
      WHERE b.status = 'on_truck' AND b.stolen_at IS NULL
        AND b.current_truck_id IS NOT NULL
        AND b.company_id IN (SELECT id FROM companies WHERE org_id = ${orgId})
      GROUP BY b.current_truck_id, bm.code
      ORDER BY n DESC, bm.code;
    `;

    const byTruck = new Map<string, { code: string; n: number }[]>();
    for (const row of breakdown) {
      const id = row.truck_id as string;
      const arr = byTruck.get(id) || [];
      arr.push({ code: row.code as string, n: row.n as number });
      byTruck.set(id, arr);
    }

    const trucks = rows.map((t) => ({
      ...t,
      breakdown: byTruck.get(t.id as string) || [],
    }));

    return NextResponse.json({ success: true, trucks });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : "Unknown error" },
      { status: 500 }
    );
  }
}

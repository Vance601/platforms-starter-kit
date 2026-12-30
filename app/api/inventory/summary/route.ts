import { NextResponse } from "next/server";
import { sql } from "@vercel/postgres";
import { normalizeBatteryType } from "@/lib/battery-types";
import { getCurrentUser } from "@/lib/current-user";
import { ensureStolenSchema } from "@/lib/stolen";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

// Real inventory summary, read live from Neon. Drives both the Inventory page
// and the Dashboard summary tiles. No hardcoded types/locations -- everything
// comes from the database, so it stays correct as stock changes.
//
// Tenancy: scoped to the caller's organization via
//   batteries -> companies (company_id) -> organizations (org_id)
// Previously this route only checked "is signed in", which meant any signed-in
// user would have seen every organization's stock. Fail-closed: no orgId
// returns zeros rather than another tenant's numbers.
const AVAILABLE = new Set(["in_warehouse", "on_truck"]);

export async function GET() {
  try {
    await ensureStolenSchema();
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json(
        { success: false, error: "Not signed in." },
        { status: 401 }
      );
    }

    const empty = {
      success: true,
      total: 0,
      inWarehouse: 0,
      onTruck: 0,
      returnedCore: 0,
      byType: {} as Record<string, number>,
      byLocation: {} as Record<string, number>,
      byStatus: {} as Record<string, number>,
      typeLocation: {} as Record<string, Record<string, number>>,
    };

    if (!user.orgId) {
      // No tenant context -- return an empty but well-formed payload.
      return NextResponse.json(empty);
    }

    const { rows } = await sql`
      SELECT
        COALESCE(bt.code, bt.name) AS battery_type,
        l.name  AS location,
        CASE WHEN b.stolen_at IS NOT NULL AND b.status::text IN ('in_warehouse', 'on_truck')
             THEN 'stolen' ELSE b.status::text END AS status,
        count(*)::int AS count
      FROM batteries b
      JOIN companies c ON c.id = b.company_id
      LEFT JOIN battery_types bt ON bt.id = b.battery_type_id
      LEFT JOIN locations     l  ON l.id  = b.location_id
      WHERE c.org_id = ${user.orgId}
      GROUP BY COALESCE(bt.code, bt.name), l.name, b.status;
    `;

    let total = 0;
    const byType: Record<string, number> = {};
    const byLocation: Record<string, number> = {};
    const byStatus: Record<string, number> = {};
    const typeLocation: Record<string, Record<string, number>> = {};

    for (const r of rows) {
      const type = normalizeBatteryType(r.battery_type);
      const loc = r.location || "Unassigned";
      const status = r.status || "unknown";
      const n = r.count || 0;

      byStatus[status] = (byStatus[status] || 0) + n;

      // Totals, per-type and per-location counts are stock available to sell:
      // in a warehouse or on a truck. Sold, cores and returns are only in byStatus.
      if (!AVAILABLE.has(status)) continue;
      total += n;
      byType[type] = (byType[type] || 0) + n;
      byLocation[loc] = (byLocation[loc] || 0) + n;

      if (!typeLocation[type]) typeLocation[type] = {};
      typeLocation[type][loc] = (typeLocation[type][loc] || 0) + n;
    }

    const inWarehouse = byStatus["in_warehouse"] || 0;
    const onTruck = byStatus["on_truck"] || 0;
    const returnedCore = byStatus["returned_core"] || 0;
    const sold = byStatus["sold"] || 0;

    return NextResponse.json({
      success: true,
      total,
      inWarehouse,
      onTruck,
      returnedCore,
      sold,
      byType,
      byLocation,
      byStatus,
      typeLocation,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : "Unknown error" },
      { status: 500 }
    );
  }
}

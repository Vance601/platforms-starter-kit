import { NextRequest, NextResponse } from "next/server";
import { getDriverContext } from "@/lib/driver-session";
import { getCurrentUser } from "@/lib/current-user";
import { findStolenBattery, recordStolenScan, STOLEN_DRIVER_MESSAGE } from "@/lib/stolen";

export const dynamic = "force-dynamic";

// Called by the driver app whenever a scanned or typed battery code is not in
// the list on screen (and as a safety check when it is). If the code belongs to
// a battery marked stolen, the attempt is logged as an alert for management and
// the driver gets the STOLEN message.
//
//   POST { code, flow, callNumber? }  -> { stolen: boolean, found: boolean, ... }
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const code = String(body?.code ?? body?.barcode ?? "").trim();
    const flow = String(body?.flow ?? "scan").slice(0, 40);
    const callNumber = body?.callNumber ? String(body.callNumber).slice(0, 40) : null;
    if (!code) return NextResponse.json({ success: false, error: "No code." }, { status: 400 });

    const ctx = await getDriverContext(req);
    let actor;
    let scope: { orgId?: string | null; companyId?: string | null };
    if (ctx) {
      actor = {
        type: "driver" as const,
        id: ctx.driverId,
        name: ctx.name,
        orgId: ctx.orgId,
        companyId: ctx.companyId,
        truckId: ctx.truckId,
      };
      scope = ctx.orgId ? { orgId: ctx.orgId } : { companyId: ctx.companyId };
    } else {
      const user = await getCurrentUser();
      if (!user) return NextResponse.json({ success: false, error: "Not signed in." }, { status: 401 });
      actor = { type: "staff" as const, id: user.userId, name: null, orgId: user.orgId };
      scope = { orgId: user.orgId };
    }

    const hit = await findStolenBattery({ code, ...scope });
    if (!hit.stolen) {
      return NextResponse.json({ success: true, found: hit.found, stolen: false });
    }
    await recordStolenScan({ battery: hit.stolen, actor, flow, callNumber, scannedCode: code });
    return NextResponse.json({
      success: true,
      found: true,
      stolen: true,
      barcode: hit.stolen.barcode,
      incidentDate: hit.stolen.stolen_incident_date,
      message: STOLEN_DRIVER_MESSAGE,
    });
  } catch (err: unknown) {
    console.error("[stolen-check]", err);
    return NextResponse.json({ success: false, stolen: false, error: "Check failed." }, { status: 500 });
  }
}

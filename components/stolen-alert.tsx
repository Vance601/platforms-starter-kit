"use client";

import { useState } from "react";

// Shared stolen-battery check for the driver app. Every scan / typed code on
// the Truck, Load, Move, Sell and Cores screens goes through checkStolenCode.
// If the code is a battery marked stolen, the server logs an alert for
// management and this returns the STOLEN message for the red banner.

export const STOLEN_FALLBACK =
  "STOLEN BATTERY. This battery was reported stolen. Do not sell, load or move it. Set it aside and tell the office. Management has been notified.";

export async function checkStolenCode(
  code: string,
  flow: string,
  callNumber?: string | null,
): Promise<{ stolen: boolean; message: string; barcode?: string }> {
  const clean = String(code || "").trim();
  if (!clean) return { stolen: false, message: "" };
  try {
    const res = await fetch("/api/battery/stolen-check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: clean, flow, callNumber: callNumber || null }),
    });
    const data = await res.json().catch(() => ({}));
    if (data?.stolen) {
      return { stolen: true, message: data.message || STOLEN_FALLBACK, barcode: data.barcode };
    }
  } catch {
    // Network problem: fall through to the normal "not found" message.
  }
  return { stolen: false, message: "" };
}

/** Hook: holds the current STOLEN alert for a screen. */
export function useStolenAlert(flow: string) {
  const [stolenMsg, setStolenMsg] = useState<string | null>(null);
  const [stolenCode, setStolenCode] = useState<string | null>(null);
  async function check(code: string, callNumber?: string | null): Promise<boolean> {
    const r = await checkStolenCode(code, flow, callNumber);
    if (r.stolen) {
      setStolenMsg(r.message);
      setStolenCode(r.barcode || code);
      return true;
    }
    return false;
  }
  function clear() {
    setStolenMsg(null);
    setStolenCode(null);
  }
  /** Call with a failed sale/move response; shows the banner if the server blocked a stolen battery. */
  function fromResponse(data: any): boolean {
    if (data?.stolen) {
      setStolenMsg(data.error || STOLEN_FALLBACK);
      setStolenCode(data.barcode || null);
      return true;
    }
    return false;
  }
  return { stolenMsg, stolenCode, check, clear, fromResponse };
}

export function StolenBanner({ message, code }: { message: string | null; code?: string | null }) {
  if (!message) return null;
  return (
    <div
      role="alert"
      style={{
        background: "#b91c1c",
        color: "#ffffff",
        border: "3px solid #fecaca",
        borderRadius: 12,
        padding: "14px 16px",
        margin: "12px 0",
        fontWeight: 700,
      }}
    >
      <div style={{ fontSize: 26, letterSpacing: 2, marginBottom: 6 }}>⚠ STOLEN</div>
      {code ? <div style={{ fontFamily: "ui-monospace, monospace", fontSize: 15, marginBottom: 6 }}>{code}</div> : null}
      <div style={{ fontSize: 15, fontWeight: 600 }}>{message}</div>
    </div>
  );
}

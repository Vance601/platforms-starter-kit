"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";

// Management view of stolen batteries: open stolen-scan alerts and the count of
// batteries currently flagged stolen. Shown on the dashboard and the Alerts page.

type Alert = {
  id: string;
  barcode: string;
  flow: string | null;
  actor_name: string | null;
  driver_name: string | null;
  truck_number: string | null;
  call_number: string | null;
  location_name: string | null;
  is_test: boolean;
  email_status: string | null;
  occurred_at: string;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
};

function fmt(iso: string) {
  try {
    return new Date(iso).toLocaleString("en-US", { timeZone: "America/Phoenix" }) + " MST";
  } catch {
    return iso;
  }
}

export default function StolenAlertsPanel({ compact = false }: { compact?: boolean }) {
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [stolenCount, setStolenCount] = useState<number>(0);
  const [loaded, setLoaded] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/stolen", { cache: "no-store" });
      if (!res.ok) return;
      const d = await res.json();
      if (d?.success) {
        setAlerts(d.alerts || []);
        setStolenCount(d.counts?.stolen || 0);
      }
    } catch {
      // ignore
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 60000);
    return () => clearInterval(t);
  }, [load]);

  async function ack(id: string) {
    await fetch("/api/admin/stolen", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "ack", alertId: id }),
    }).catch(() => {});
    void load();
  }

  if (!loaded) return null;
  const open = alerts.filter((a) => !a.acknowledged_at);
  if (compact && open.length === 0 && stolenCount === 0) return null;
  const list = showAll ? alerts : open;

  return (
    <div
      style={{
        border: open.length ? "2px solid #dc2626" : "1px solid #334155",
        background: open.length ? "#450a0a" : "#0f172a",
        color: "#f8fafc",
        borderRadius: 12,
        padding: 16,
        margin: "12px 0",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ fontWeight: 700, fontSize: 16 }}>
          {open.length ? `⚠ ${open.length} stolen-battery scan alert${open.length === 1 ? "" : "s"}` : "Stolen batteries"}
          <span style={{ fontWeight: 500, color: "#cbd5e1", marginLeft: 8 }}>
            {stolenCount} batter{stolenCount === 1 ? "y" : "ies"} flagged stolen
          </span>
        </div>
        <div style={{ display: "flex", gap: 10, fontSize: 13 }}>
          <button type="button" onClick={() => setShowAll((v) => !v)} style={{ color: "#93c5fd", background: "none", border: "none", cursor: "pointer" }}>
            {showAll ? "Show open only" : "Show all"}
          </button>
          <Link href="/admin/stolen" style={{ color: "#93c5fd" }}>Manage stolen batteries</Link>
        </div>
      </div>
      {list.length === 0 ? (
        <div style={{ fontSize: 13, color: "#cbd5e1", marginTop: 8 }}>No {showAll ? "" : "open "}stolen-scan alerts.</div>
      ) : (
        <div style={{ overflowX: "auto", marginTop: 10 }}>
          <table style={{ width: "100%", fontSize: 13, borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ textAlign: "left", color: "#cbd5e1" }}>
                <th style={{ padding: 4 }}>Time</th>
                <th style={{ padding: 4 }}>Tag</th>
                <th style={{ padding: 4 }}>Scanned by</th>
                <th style={{ padding: 4 }}>Truck</th>
                <th style={{ padding: 4 }}>Call #</th>
                <th style={{ padding: 4 }}>Screen</th>
                <th style={{ padding: 4 }}>Location</th>
                <th style={{ padding: 4 }}>Email</th>
                <th style={{ padding: 4 }}></th>
              </tr>
            </thead>
            <tbody>
              {list.map((a) => (
                <tr key={a.id} style={{ borderTop: "1px solid #334155", opacity: a.acknowledged_at ? 0.6 : 1 }}>
                  <td style={{ padding: 4, whiteSpace: "nowrap" }}>{fmt(a.occurred_at)}</td>
                  <td style={{ padding: 4, fontFamily: "ui-monospace, monospace" }}>{a.barcode}</td>
                  <td style={{ padding: 4 }}>{a.driver_name || a.actor_name || "-"}{a.is_test ? " (test)" : ""}</td>
                  <td style={{ padding: 4 }}>{a.truck_number || "-"}</td>
                  <td style={{ padding: 4 }}>{a.call_number || "-"}</td>
                  <td style={{ padding: 4 }}>{a.flow || "-"}</td>
                  <td style={{ padding: 4 }}>{a.location_name || "-"}</td>
                  <td style={{ padding: 4 }}>{a.email_status || "-"}</td>
                  <td style={{ padding: 4 }}>
                    {a.acknowledged_at ? (
                      <span>Seen{a.acknowledged_by ? ` by ${a.acknowledged_by}` : ""}</span>
                    ) : (
                      <button type="button" onClick={() => void ack(a.id)} style={{ background: "#dc2626", color: "#fff", border: "none", borderRadius: 6, padding: "3px 8px", cursor: "pointer" }}>
                        Mark seen
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

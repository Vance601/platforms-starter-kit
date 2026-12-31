"use client";

import { useCallback, useEffect, useState } from "react";
import { BarcodeReader } from "@/components/barcode-reader";

// Physical scan count UI, shared by /admin/count (staff) and /driver/count (drivers).
// Scans go to /api/driver/count, which never raises a stolen alert or email.

type Target = { id: string; truck_number?: string; name?: string };
type Row = {
  scanId?: string;
  batteryId?: string | null;
  barcode: string;
  size?: string;
  status?: string;
  systemLocation?: string;
  stolenFlagged?: boolean;
  restored?: boolean;
  restoredBy?: string | null;
};
type Comparison = {
  expectedCount: number;
  expectedAvailable: number;
  expectedStolenFlagged: number;
  scannedCount: number;
  matched: Row[];
  missing: Row[];
  unexpected: Row[];
  stolenFound: Row[];
  unknown: Row[];
};
type Count = {
  id: string;
  target_type: string;
  target_label: string;
  started_by: string | null;
  started_at: string;
  finished_at: string | null;
};

const box: React.CSSProperties = { border: "1px solid #e2e8f0", borderRadius: 10, padding: 12, marginTop: 12, background: "#fff" };

function List({ title, rows, color, empty, action }: { title: string; rows: Row[]; color: string; empty: string; action?: (r: Row) => React.ReactNode }) {
  return (
    <div style={{ ...box, borderColor: color }}>
      <div style={{ fontWeight: 700, color }}>
        {title} ({rows.length})
      </div>
      {rows.length === 0 ? (
        <div style={{ color: "#64748b", fontSize: 14 }}>{empty}</div>
      ) : (
        <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
          {rows.map((r, i) => (
            <li key={(r.scanId || r.batteryId || r.barcode) + i} style={{ marginBottom: 4 }}>
              <span style={{ fontFamily: "monospace" }}>{r.barcode}</span>
              {r.size ? ` · ${r.size}` : ""}
              {r.systemLocation ? ` · system: ${r.systemLocation}` : ""}
              {r.stolenFlagged ? " · flagged stolen" : ""}
              {action ? action(r) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function ScanCount({ driverMode }: { driverMode?: boolean }) {
  const [trucks, setTrucks] = useState<Target[]>([]);
  const [locations, setLocations] = useState<Target[]>([]);
  const [recent, setRecent] = useState<any[]>([]);
  const [canRestore, setCanRestore] = useState(false);
  const [pick, setPick] = useState("");
  const [count, setCount] = useState<Count | null>(null);
  const [cmp, setCmp] = useState<Comparison | null>(null);
  const [last, setLast] = useState<{ result: string; message: string; batteryId?: string | null; canRestore?: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadTargets = useCallback(async () => {
    const res = await fetch("/api/driver/count", { cache: "no-store" });
    const d = await res.json().catch(() => ({}));
    if (!d?.success) {
      setError(d?.error || "Could not load trucks.");
      return;
    }
    setTrucks(d.trucks || []);
    setLocations(d.locations || []);
    setRecent(d.recent || []);
    setCanRestore(Boolean(d.canRestore));
  }, []);

  useEffect(() => {
    void loadTargets();
  }, [loadTargets]);

  const post = async (body: any) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/driver/count", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await res.json().catch(() => ({}));
      if (!d?.success) setError(d?.error || "Something went wrong.");
      return d;
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    const [targetType, targetId] = pick.split(":");
    if (!targetId) return;
    const d = await post({ action: "start", targetType, targetId });
    if (d?.success) {
      setCount(d.count);
      setCmp(d.comparison);
      setLast(null);
    }
  };

  const open = async (id: string) => {
    const res = await fetch(`/api/driver/count?id=${encodeURIComponent(id)}`, { cache: "no-store" });
    const d = await res.json().catch(() => ({}));
    if (d?.success) {
      setCount(d.count);
      setCmp(d.comparison);
      setCanRestore(Boolean(d.canRestore));
      setLast(null);
    } else setError(d?.error || "Could not open count.");
  };

  const onScan = async (code: string) => {
    if (!count || busy) return;
    const d = await post({ action: "scan", countId: count.id, code });
    if (d?.success) {
      setLast(d.scan);
      setCmp(d.comparison);
    }
  };

  const restore = async (batteryId: string, barcode: string) => {
    if (!count) return;
    if (!window.confirm(`Restore ${barcode} and return it to ${count.target_label}? This clears the stolen flag and is logged.`)) return;
    const d = await post({ action: "restore", countId: count.id, batteryId });
    if (d?.success) {
      setCmp(d.comparison);
      setLast({ result: "restored", message: d.message });
    }
  };

  const finish = async () => {
    if (!count) return;
    const d = await post({ action: "finish", countId: count.id });
    if (d?.success) {
      setCount(d.count);
      setCmp(d.comparison);
    }
  };

  const undo = async (scanId?: string) => {
    if (!count || !scanId) return;
    const d = await post({ action: "undo", countId: count.id, scanId });
    if (d?.success) setCmp(d.comparison);
  };

  const lastColor =
    last?.result === "matched" || last?.result === "restored"
      ? "#15803d"
      : last?.result === "stolen_found"
        ? "#b91c1c"
        : last?.result === "duplicate"
          ? "#475569"
          : "#b45309";

  return (
    <div style={{ maxWidth: 760, margin: "0 auto", padding: 16 }}>
      <h1 style={{ fontSize: 24, fontWeight: 700 }}>Scan Count</h1>
      <p style={{ color: "#475569" }}>
        Pick a truck or the warehouse, then scan every battery that is physically there. The app compares your scans with
        what the system expects. Scanning a stolen-flagged battery here does not block it or send an alert email.
      </p>
      {error ? <div style={{ ...box, borderColor: "#b91c1c", color: "#b91c1c" }}>{error}</div> : null}

      {!count ? (
        <div style={box}>
          <label style={{ fontWeight: 600 }}>Count location</label>
          <select
            value={pick}
            onChange={(e) => setPick(e.target.value)}
            style={{ display: "block", width: "100%", padding: 10, marginTop: 6, fontSize: 16 }}
          >
            <option value="">Choose a truck or warehouse…</option>
            <optgroup label="Warehouse">
              {locations.map((l) => (
                <option key={l.id} value={`warehouse:${l.id}`}>
                  Warehouse {l.name}
                </option>
              ))}
            </optgroup>
            <optgroup label="Trucks">
              {trucks.map((t) => (
                <option key={t.id} value={`truck:${t.id}`}>
                  Truck {t.truck_number}
                </option>
              ))}
            </optgroup>
          </select>
          <button
            onClick={start}
            disabled={!pick || busy}
            style={{ marginTop: 10, padding: "10px 16px", fontSize: 16, fontWeight: 600, background: "#1d4ed8", color: "#fff", borderRadius: 8 }}
          >
            Start count
          </button>

          {recent.length ? (
            <div style={{ marginTop: 16 }}>
              <div style={{ fontWeight: 600 }}>Recent counts</div>
              <ul style={{ paddingLeft: 18 }}>
                {recent.map((r) => (
                  <li key={r.id}>
                    <button onClick={() => open(r.id)} style={{ textDecoration: "underline" }}>
                      {r.target_label}
                    </button>{" "}
                    · {new Date(r.started_at).toLocaleString()} · {r.started_by || ""}{" "}
                    {r.finished_at ? "· finished" : "· open"}
                    {r.summary
                      ? ` · scanned ${r.summary.scanned}, missing ${r.summary.missing}, unexpected ${r.summary.unexpected}, stolen found ${r.summary.stolenFound}`
                      : ""}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : (
        <>
          <div style={box}>
            <div style={{ fontWeight: 700, fontSize: 18 }}>
              {count.target_label} {count.finished_at ? "(finished)" : ""}
            </div>
            {cmp ? (
              <div style={{ color: "#475569" }}>
                System expects {cmp.expectedCount} here ({cmp.expectedAvailable} available
                {cmp.expectedStolenFlagged ? `, ${cmp.expectedStolenFlagged} flagged stolen` : ""}). Scanned {cmp.scannedCount}.
              </div>
            ) : null}
            <div style={{ marginTop: 10 }}>
              <BarcodeReader onScan={(code: string) => void onScan(code)} label="Scan a battery tag" />
            </div>
            {last ? (
              <div style={{ marginTop: 10, padding: 10, borderRadius: 8, border: `2px solid ${lastColor}`, color: lastColor, fontWeight: 600 }}>
                {last.message}
                {last.result === "stolen_found" && last.batteryId ? (
                  canRestore ? (
                    <button
                      onClick={() => restore(last.batteryId!, last.message.split(":")[0])}
                      style={{ display: "block", marginTop: 8, padding: "8px 14px", background: "#15803d", color: "#fff", borderRadius: 8 }}
                    >
                      Restore to {count.target_label}
                    </button>
                  ) : (
                    <div style={{ marginTop: 6, fontWeight: 400 }}>Set it aside. A manager can restore it from this count.</div>
                  )
                ) : null}
              </div>
            ) : null}
            <div style={{ marginTop: 10, display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button onClick={finish} disabled={busy} style={{ padding: "8px 14px", background: "#0f172a", color: "#fff", borderRadius: 8 }}>
                Finish count
              </button>
              <button
                onClick={() => {
                  setCount(null);
                  setCmp(null);
                  setLast(null);
                  void loadTargets();
                }}
                style={{ padding: "8px 14px", border: "1px solid #cbd5e1", borderRadius: 8 }}
              >
                Back to counts
              </button>
            </div>
          </div>

          {cmp ? (
            <>
              <List
                title="Flagged stolen but found"
                rows={cmp.stolenFound}
                color="#b91c1c"
                empty="None found."
                action={(r) =>
                  r.restored ? (
                    <span style={{ color: "#15803d" }}> · restored{r.restoredBy ? ` by ${r.restoredBy}` : ""}</span>
                  ) : canRestore && r.batteryId && (r.status === "on_truck" || r.status === "in_warehouse") ? (
                    <button
                      onClick={() => restore(r.batteryId!, r.barcode)}
                      style={{ marginLeft: 8, padding: "4px 10px", background: "#15803d", color: "#fff", borderRadius: 6 }}
                    >
                      Restore to {count.target_label}
                    </button>
                  ) : !canRestore ? (
                    <span> · manager can restore</span>
                  ) : (
                    <span> · not in stock ({r.status}); review before restoring</span>
                  )
                }
              />
              <List
                title="Missing (expected here, not scanned)"
                rows={cmp.missing}
                color="#b45309"
                empty="Nothing missing."
              />
              <List title="Unexpected (scanned here, system says elsewhere)" rows={cmp.unexpected} color="#7c3aed" empty="None." />
              <List title="Unknown codes" rows={cmp.unknown} color="#475569" empty="None." />
              <List
                title="Matched"
                rows={cmp.matched}
                color="#15803d"
                empty="None yet."
                action={(r) =>
                  !count.finished_at ? (
                    <button onClick={() => undo(r.scanId)} style={{ marginLeft: 8, textDecoration: "underline", fontSize: 13 }}>
                      undo
                    </button>
                  ) : null
                }
              />
            </>
          ) : null}
        </>
      )}
      {driverMode ? null : null}
    </div>
  );
}

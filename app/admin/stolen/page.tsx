"use client";

import { useCallback, useEffect, useState } from "react";
import StolenAlertsPanel from "@/components/stolen-alerts-panel";

// Admin: mark or unmark batteries as stolen by pasting tag IDs, see the
// current stolen list and the stolen-scan alerts.

type StolenRow = {
  id: string;
  barcode: string;
  status: string;
  stolen_at: string;
  stolen_incident_date: string | null;
  stolen_note: string | null;
  stolen_marked_by: string | null;
  truck_number: string | null;
  location_name: string | null;
  model_code: string | null;
};

export default function StolenAdminPage() {
  const [tags, setTags] = useState("");
  const [incidentDate, setIncidentDate] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [stolen, setStolen] = useState<StolenRow[]>([]);

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/stolen", { cache: "no-store" });
    const d = await res.json().catch(() => ({}));
    if (d?.success) setStolen(d.stolen || []);
    else setError(d?.error || "Could not load stolen batteries.");
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function submit(action: "mark" | "unmark", dryRun: boolean) {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const res = await fetch("/api/admin/stolen", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, tags, incidentDate: incidentDate || null, note: note || null, dryRun }),
      });
      const d = await res.json().catch(() => ({}));
      if (!d?.success) setError(d?.error || "Failed.");
      else {
        setResult(d);
        if (!dryRun) await load();
      }
    } catch {
      setError("Network error.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="container mx-auto py-6 space-y-6">
      <h1 className="text-3xl font-bold">Stolen Batteries</h1>
      <p className="text-sm text-muted-foreground">
        Batteries marked stolen stay in the system with their history, but are left out of available stock, truck counts and
        the daily report. If a driver scans one, they see a red STOLEN alert, the sale or move is blocked, and it shows up
        in the alert list below (owners and managers are also emailed).
      </p>

      <StolenAlertsPanel />

      <div className="rounded-lg border p-4 space-y-3">
        <h2 className="text-xl font-semibold">Mark or unmark batteries</h2>
        <label className="block text-sm font-medium">Tag IDs (paste one per line, or separated by commas or spaces)</label>
        <textarea
          className="w-full min-h-[140px] rounded border p-2 font-mono text-sm bg-background"
          value={tags}
          onChange={(e) => setTags(e.target.value)}
          placeholder={"DG-PHX-24F-20261218-0004\nDG-PHX-35-20261214-0001"}
        />
        <div className="flex flex-wrap gap-3">
          <label className="text-sm">
            Incident date{" "}
            <input type="date" className="rounded border p-1 bg-background" value={incidentDate} onChange={(e) => setIncidentDate(e.target.value)} />
          </label>
          <label className="text-sm flex-1 min-w-[240px]">
            Note{" "}
            <input className="w-full rounded border p-1 bg-background" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Truck break-in 12/24/2026" />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button disabled={busy} onClick={() => void submit("mark", true)} className="rounded border px-3 py-2 text-sm">Preview mark</button>
          <button disabled={busy} onClick={() => void submit("mark", false)} className="rounded bg-red-600 text-white px-3 py-2 text-sm">Mark as stolen</button>
          <button disabled={busy} onClick={() => void submit("unmark", true)} className="rounded border px-3 py-2 text-sm">Preview unmark</button>
          <button disabled={busy} onClick={() => void submit("unmark", false)} className="rounded bg-slate-700 text-white px-3 py-2 text-sm">Unmark stolen</button>
        </div>
        {error ? <p className="text-sm text-red-600">{error}</p> : null}
        {result ? (
          <div className="text-sm space-y-1">
            <p className="font-medium">
              {result.dryRun ? "Preview: " : ""}
              {result.action === "mark" ? "Mark stolen" : "Unmark stolen"}: {result.changed.length} {result.dryRun ? "would change" : "changed"},
              {" "}{result.already.length} already {result.action === "mark" ? "stolen" : "not stolen"}, {result.notFound.length} not found.
            </p>
            {result.changed.length ? (
              <p className="font-mono text-xs break-all">{result.changed.map((c: any) => `${c.barcode} (${c.status}${c.truck ? ", truck " + c.truck : ""})`).join(", ")}</p>
            ) : null}
            {result.notFound.length ? <p className="text-red-600">Not found: {result.notFound.join(", ")}</p> : null}
          </div>
        ) : null}
      </div>

      <div className="rounded-lg border p-4">
        <h2 className="text-xl font-semibold mb-2">Currently flagged stolen ({stolen.length})</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left">
                <th className="p-1">Tag</th><th className="p-1">Size</th><th className="p-1">Status</th><th className="p-1">Truck</th>
                <th className="p-1">Location</th><th className="p-1">Incident</th><th className="p-1">Note</th><th className="p-1">Marked by</th>
              </tr>
            </thead>
            <tbody>
              {stolen.map((s) => (
                <tr key={s.id} className="border-t">
                  <td className="p-1 font-mono">{s.barcode}</td>
                  <td className="p-1">{s.model_code}</td>
                  <td className="p-1">{s.status}</td>
                  <td className="p-1">{s.truck_number || "-"}</td>
                  <td className="p-1">{s.location_name || "-"}</td>
                  <td className="p-1">{s.stolen_incident_date || "-"}</td>
                  <td className="p-1">{s.stolen_note || "-"}</td>
                  <td className="p-1">{s.stolen_marked_by || "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

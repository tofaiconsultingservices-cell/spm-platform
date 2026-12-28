"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Smartphone } from "lucide-react";
import toast from "react-hot-toast";
import { useAuth } from "@/contexts/AuthContext";
import type { TerminalPayment } from "@/lib/payments/tap-to-pay";

/** Cobros de Tap to Pay o del link de pago que no se pudieron ligar solos a un ticket. No ocupa espacio si no hay ninguno. */
export default function TapToPayInbox({ isDark }: { isDark: boolean }) {
  const { firebaseUser } = useAuth();
  const [payments, setPayments] = useState<TerminalPayment[]>([]);
  const [failed, setFailed] = useState(false);
  const [folios, setFolios] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);

  const call = useCallback(async (body?: object) => {
    if (!firebaseUser) throw new Error("Inicia sesión de nuevo.");
    const res = await fetch("/api/payments/terminal", {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${await firebaseUser.getIdToken()}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? "No se pudo completar.");
    return data;
  }, [firebaseUser]);

  useEffect(() => {
    if (!firebaseUser) return;
    let active = true;
    const load = () => call()
      .then(d => { if (active) { setPayments(d.payments); setFailed(false); } })
      .catch(() => { if (active) setFailed(true); });
    load();
    const timer = setInterval(load, 60_000);
    return () => { active = false; clearInterval(timer); };
  }, [firebaseUser, call]);

  async function resolve(p: TerminalPayment, action: "assign" | "dismiss") {
    setBusy(p.id);
    try {
      await call({ paymentId: p.id, action, ticketId: folios[p.id] });
      setPayments(list => list.filter(x => x.id !== p.id));
      toast.success(action === "assign" ? "Pago registrado en el ticket" : "Cobro marcado sin ticket");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "No se pudo completar.");
    } finally {
      setBusy(null);
    }
  }

  const muted = isDark ? "text-slate-400" : "text-slate-500";
  if (failed && payments.length === 0) {
    return <p className={`text-sm ${muted}`}>No se pudieron cargar los cobros sin asignar. Se intentará de nuevo en un minuto.</p>;
  }
  if (payments.length === 0) return null;

  return (
    <section className={`rounded-2xl border p-5 ${isDark ? "bg-amber-950/20 border-amber-800/40" : "bg-amber-50 border-amber-200"}`}>
      <h3 className={`flex items-center gap-2 font-display font-bold text-base ${isDark ? "text-white" : "text-slate-900"}`}>
        <Smartphone size={16} /> Cobros sin asignar ({payments.length})
      </h3>
      <p className={`text-sm mt-1 ${muted}`}>
        Escribe el folio del ticket. Si fue una prueba o una venta sin ticket, elige &quot;Sin ticket&quot;.
      </p>
      <ul className="mt-3 space-y-3">
        {payments.map(p => (
          <li key={p.id} className="flex flex-col sm:flex-row sm:items-center gap-3">
            <div className="flex-1 min-w-0">
              <p className={`text-sm font-bold ${isDark ? "text-white" : "text-slate-900"}`}>
                ${p.amount.toLocaleString("es-MX")} MXN
                <span className={`font-normal ml-2 ${muted}`}>
                  {new Date(p.paidAt).toLocaleString("es-MX", { dateStyle: "medium", timeStyle: "short" })}
                </span>
              </p>
              <p className={`text-xs ${muted}`}>
                {p.source} · {p.reason}{p.note && ` · Escribieron: "${p.note}"`}
              </p>
            </div>
            <form className="flex gap-2" onSubmit={e => { e.preventDefault(); resolve(p, "assign"); }}>
              <input
                value={folios[p.id] ?? ""}
                onChange={e => setFolios(f => ({ ...f, [p.id]: e.target.value }))}
                placeholder="SPM-0015" aria-label="Folio del ticket" required
                className={`w-28 px-3 py-2 rounded-xl border text-sm outline-none ${
                  isDark ? "bg-slate-900 border-white/10 text-white" : "bg-white border-gray-200 text-slate-900"
                }`}
              />
              <button type="submit" disabled={busy !== null}
                className="px-4 py-2 rounded-xl bg-[var(--color-spm-red)] hover:bg-[var(--color-spm-red-dark)] text-white text-sm font-bold disabled:opacity-50">
                {busy === p.id ? <Loader2 size={14} className="animate-spin" /> : "Asignar"}
              </button>
              <button type="button" disabled={busy !== null} onClick={() => resolve(p, "dismiss")}
                className={`px-3 py-2 rounded-xl border text-sm disabled:opacity-50 ${
                  isDark ? "border-white/10 text-slate-300" : "border-gray-200 text-slate-600"
                }`}>
                Sin ticket
              </button>
            </form>
          </li>
        ))}
      </ul>
    </section>
  );
}

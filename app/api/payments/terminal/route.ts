/**
 * /api/payments/terminal — cobros de Tap to Pay y del link de pago general sin asignar
 *
 * GET  → { payments } cobros pendientes de asignar a un ticket
 * POST { paymentId, action: "assign", ticketId } | { paymentId, action: "dismiss" }
 *
 * Auth: staff (operador o superior).
 */
import { NextRequest, NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth-request";
import { hasMinimumRole } from "@/lib/auth-server";
import {
  assignPayment, dismissPayment, listUnassignedPayments, TapToPayError,
} from "@/lib/payments/tap-to-pay";

async function getStaff(req: NextRequest) {
  const user = await getRequestUser(req);
  return user && hasMinimumRole(user.role, "operador") ? user : null;
}

export async function GET(req: NextRequest) {
  if (!(await getStaff(req))) return NextResponse.json({ error: "No autorizado" }, { status: 403 });
  try {
    return NextResponse.json({ payments: await listUnassignedPayments() });
  } catch (err) {
    console.error("[TapToPay] list failed:", err);
    return NextResponse.json({ error: "No se pudieron cargar los cobros." }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const user = await getStaff(req);
  if (!user) return NextResponse.json({ error: "No autorizado" }, { status: 403 });

  let body: { paymentId?: unknown; action?: unknown; ticketId?: unknown };
  try { body = await req.json(); } catch { return NextResponse.json({ error: "JSON inválido" }, { status: 400 }); }

  const { paymentId, action, ticketId } = body ?? {};
  if (typeof paymentId !== "string" || !/^pi_\w+$/.test(paymentId)) {
    return NextResponse.json({ error: "Falta paymentId" }, { status: 400 });
  }

  try {
    if (action === "assign" && typeof ticketId === "string") await assignPayment(paymentId, ticketId, user.uid);
    else if (action === "dismiss") await dismissPayment(paymentId, user.uid);
    else return NextResponse.json({ error: "Acción inválida" }, { status: 400 });
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof TapToPayError) return NextResponse.json({ error: err.message }, { status: 409 });
    console.error("[TapToPay] resolve failed:", paymentId, err);
    return NextResponse.json({ error: "No se pudo guardar. Intenta de nuevo." }, { status: 500 });
  }
}

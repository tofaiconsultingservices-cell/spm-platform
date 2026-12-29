/**
 * Cobros que traen el folio del ticket (SPM-0015) escrito a mano:
 *
 * - Tap to Pay: el operador lo pone en la nota de la app Stripe Terminal
 *   (metadata.x_terminal_standalone_note).
 * - Link de pago / QR general: el cliente lo escribe en el campo personalizado del link.
 *
 * El webhook registra el pago en ese ticket.
 * Si el folio falta, no existe o no cuadra con el saldo, el cobro queda "sin-asignar"
 * y el staff lo resuelve en CRM → Pagos.
 *
 * Cada cobro tiene un documento en `terminal_payments/{paymentIntentId}`: evita registrar dos veces
 * el mismo pago cuando Stripe reenvía el evento. Solo lo lee y escribe el servidor (Admin SDK).
 */
import type Stripe from "stripe";
import { FieldValue } from "firebase-admin/firestore";
import { getAdminDb } from "@/lib/firebase-admin";

const COL = "terminal_payments";
const NOTE_KEY = "x_terminal_standalone_note";

export type TerminalPaymentStatus = "asignado" | "sin-asignar" | "sin-ticket";

/** Origen del cobro. Los documentos sin este dato son de Tap to Pay. */
export type ChargeSource = "Tap to Pay" | "Link de pago";

export interface TerminalPayment {
  id: string;
  source: ChargeSource;
  amount: number;
  note: string;
  status: TerminalPaymentStatus;
  reason: string | null;
  ticketId: string | null;
  /** Fecha del cobro en milisegundos */
  paidAt: number;
}

/** Error que se puede mostrar tal cual al operador. */
export class TapToPayError extends Error {}

/** Folio normalizado ("spm 15" → "SPM-0015"), o null si no hay ninguno o hay varios distintos. */
export function parseTicketFolio(text: string | null | undefined): string | null {
  const folios = new Set(
    [...(text ?? "").matchAll(/\bSPM[\s\-–—_#]*(\d{1,6})\b/gi)].map(
      m => `SPM-${String(Number(m[1])).padStart(4, "0")}`,
    ),
  );
  return folios.size === 1 ? [...folios][0] : null;
}

const money = (n: number) => `$${n.toLocaleString("es-MX")} MXN`;
const cents = (n: number) => Math.round(n * 100);

/** Motivo por el que el cobro no debe registrarse solo en el ticket, o null si cuadra. */
function mismatch(ticket: Record<string, unknown>, amount: number): string | null {
  if (ticket.status === "cancelado") return "El ticket está cancelado";
  if (ticket.status === "pagado") return "El ticket ya estaba pagado";
  const finalCost = (ticket.finalCost ?? 0) as number;
  const remaining = finalCost - ((ticket.totalPaid ?? 0) as number);
  if (finalCost > 0 && cents(amount) > cents(remaining)) {
    return `El cobro es mayor que el saldo del ticket (${money(Math.max(0, remaining))})`;
  }
  return null;
}

interface Charge { id: string; source: ChargeSource; amount: number; note: string; paidAt: number }

/**
 * Registra el cobro. Desde el webhook (`staff` ausente) lo que no cuadra queda sin asignar;
 * desde el CRM se informa al operador con TapToPayError.
 */
async function applyCharge(
  charge: Charge | { id: string },
  folio: string | null,
  staff?: { uid: string },
): Promise<TerminalPaymentStatus> {
  const db = getAdminDb();
  const ref = db.collection(COL).doc(charge.id);

  return db.runTransaction(async tx => {
    const saved = await tx.get(ref);
    const prev = saved.data() as Omit<TerminalPayment, "id"> | undefined;

    if (staff) {
      if (!prev) throw new TapToPayError("No se encontró el cobro.");
      if (prev.status !== "sin-asignar") throw new TapToPayError("Este cobro ya se había resuelto.");
    } else if (prev) {
      return prev.status; // Evento repetido
    }

    const data: Charge = staff
      ? { ...prev!, id: charge.id, source: prev!.source ?? "Tap to Pay" }
      : (charge as Charge);
    let reason: string | null = folio ? null : "No trae un folio de ticket";
    let ticketRef: FirebaseFirestore.DocumentReference | null = null;
    let ticket: Record<string, unknown> = {};

    if (folio) {
      const found = await tx.get(db.collection("service_tickets").where("ticketId", "==", folio).limit(1));
      if (found.empty) reason = `No existe el ticket ${folio}`;
      else {
        ticketRef = found.docs[0].ref;
        ticket = found.docs[0].data();
        reason = mismatch(ticket, data.amount);
      }
    }

    if (reason || !ticketRef) {
      if (staff) throw new TapToPayError(`${reason}.`);
      tx.set(ref, {
        source: data.source, amount: data.amount, note: data.note, paidAt: data.paidAt,
        status: "sin-asignar", reason, ticketId: null,
        createdAt: FieldValue.serverTimestamp(),
      });
      return "sin-asignar";
    }

    // Todas las lecturas van antes de las escrituras
    const clientId = ticket.clientId as string | undefined;
    const clientRef = clientId ? db.collection("clients").doc(clientId) : null;
    const hasClient = clientRef ? (await tx.get(clientRef)).exists : false;

    const finalCost = (ticket.finalCost ?? 0) as number;
    const totalPaid = (cents((ticket.totalPaid ?? 0) as number) + cents(data.amount)) / 100;
    // Sin costo final no se sabe si ya liquidó: se deja como pago parcial
    const isFullyPaid = finalCost > 0 && cents(totalPaid) >= cents(finalCost);
    const by = staff?.uid ?? "stripe-webhook";

    tx.update(ticketRef, {
      payments: FieldValue.arrayUnion({
        id: `PAY-${data.id}`,
        type: isFullyPaid ? "final" : "parcial",
        method: "stripe",
        amount: data.amount,
        note: data.source,
        stripePaymentIntentId: data.id,
        registeredBy: by,
        createdAt: new Date(data.paidAt),
      }),
      totalPaid,
      updatedAt: FieldValue.serverTimestamp(),
      statusHistory: FieldValue.arrayUnion({
        status: isFullyPaid ? "pagado" : ticket.status,
        timestamp: new Date(),
        note: `Pago ${isFullyPaid ? "final" : "parcial"} con ${data.source} — ${money(data.amount)} — ${data.id}`,
        userId: by,
      }),
      ...(isFullyPaid
        ? { status: "pagado", paymentMethod: "stripe", paidAt: FieldValue.serverTimestamp() }
        : {}),
    });
    if (clientRef && hasClient) {
      tx.update(clientRef, {
        totalPaid: FieldValue.increment(data.amount),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    tx.set(ref, {
      source: data.source, amount: data.amount, note: data.note, paidAt: data.paidAt,
      status: "asignado", reason: null, ticketId: folio,
      resolvedBy: by, updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return "asignado";
  });
}

/** Atiende payment_intent.succeeded de cobros en persona. Devuelve false si el evento es de otro tipo. */
export async function handleTapToPayEvent(event: Stripe.Event): Promise<boolean> {
  if (event.type !== "payment_intent.succeeded") return false;
  const pi = event.data.object;
  // Los pagos en línea ya se registran con checkout.session.*
  if (!pi.payment_method_types.includes("card_present")) return false;

  const note = pi.metadata?.[NOTE_KEY]?.trim() ?? "";
  const status = await applyCharge(
    { id: pi.id, source: "Tap to Pay", amount: pi.amount_received / 100, note, paidAt: event.created * 1000 },
    parseTicketFolio(note),
  );
  console.info(`[TapToPay] ${pi.id} — ${status}`);
  return true;
}

/**
 * Atiende pagos de un link de pago con campo personalizado (el del QR general).
 * Los links que genera el CRM no entran aquí: ya llevan el ticket en metadata.
 */
export async function handlePaymentLinkEvent(event: Stripe.Event): Promise<boolean> {
  if (event.type !== "checkout.session.completed" && event.type !== "checkout.session.async_payment_succeeded") return false;
  const s = event.data.object;
  if (!s.payment_link || s.mode !== "payment" || s.metadata?.ticketId || s.metadata?.orderId) return false;
  const fields = s.custom_fields ?? [];
  if (fields.length === 0) return false;
  if (s.payment_status !== "paid") return true; // Pago pendiente: se registra cuando se confirme

  const paymentId = typeof s.payment_intent === "string" ? s.payment_intent : s.payment_intent?.id;
  if (!paymentId || !s.amount_total) return true;

  const note = fields.map(f => f.text?.value ?? f.numeric?.value ?? "").join(" ").trim();
  const status = await applyCharge(
    { id: paymentId, source: "Link de pago", amount: s.amount_total / 100, note, paidAt: event.created * 1000 },
    parseTicketFolio(note),
  );
  console.info(`[PaymentLink] ${paymentId} — ${status}`);
  return true;
}

/** Cobros que faltan por asignar, del más reciente al más antiguo. */
export async function listUnassignedPayments(): Promise<TerminalPayment[]> {
  const snap = await getAdminDb().collection(COL).where("status", "==", "sin-asignar").get();
  return snap.docs
    .map(d => {
      const p = d.data();
      return {
        id: d.id, source: p.source ?? "Tap to Pay", amount: p.amount, note: p.note, status: p.status,
        reason: p.reason, ticketId: p.ticketId, paidAt: p.paidAt,
      } as TerminalPayment;
    })
    .sort((a, b) => b.paidAt - a.paidAt);
}

/** El staff asigna un cobro pendiente a un ticket. */
export async function assignPayment(paymentId: string, folioText: string, uid: string): Promise<void> {
  const folio = parseTicketFolio(/^\s*\d+\s*$/.test(folioText) ? `SPM-${folioText.trim()}` : folioText);
  if (!folio) throw new TapToPayError("Escribe un folio válido, por ejemplo SPM-0015.");
  await applyCharge({ id: paymentId }, folio, { uid });
}

/** El cobro no corresponde a ningún ticket (prueba, venta de mostrador). */
export async function dismissPayment(paymentId: string, uid: string): Promise<void> {
  const db = getAdminDb();
  const ref = db.collection(COL).doc(paymentId);
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new TapToPayError("No se encontró el cobro.");
    if (snap.data()?.status !== "sin-asignar") throw new TapToPayError("Este cobro ya se había resuelto.");
    tx.update(ref, { status: "sin-ticket", resolvedBy: uid, updatedAt: FieldValue.serverTimestamp() });
  });
}

import { describe, it, expect, vi, beforeEach } from "vitest";
import type Stripe from "stripe";
import { getAdminDb } from "@/lib/firebase-admin";
import {
  parseTicketFolio, handleTapToPayEvent, handlePaymentLinkEvent, assignPayment, dismissPayment, listUnassignedPayments,
} from "@/lib/payments/tap-to-pay";

type Doc = Record<string, unknown>;
type Ref = { col: string; id: string };
let store: Record<string, Record<string, Doc>>;

/** Firestore mínimo en memoria: resuelve increment y arrayUnion, y exige leer antes de escribir. */
function fakeDb() {
  const docSnap = (ref: Ref) => ({
    id: ref.id, ref, exists: !!store[ref.col]?.[ref.id], data: () => store[ref.col]?.[ref.id],
  });
  const apply = (ref: Ref, data: Doc, base: Doc) => {
    const out = { ...base };
    for (const [k, v] of Object.entries(data)) {
      const op = v as { _type?: string; value?: number; values?: unknown[] } | null;
      if (op?._type === "increment") out[k] = ((out[k] as number) ?? 0) + op.value!;
      else if (op?._type === "arrayUnion") out[k] = [...((out[k] as unknown[]) ?? []), ...op.values!];
      else out[k] = v;
    }
    (store[ref.col] ??= {})[ref.id] = out;
  };
  const query = (col: string, field: string, value: unknown) => {
    const get = async () => {
      const docs = Object.keys(store[col] ?? {}).filter(id => store[col][id][field] === value).map(id => docSnap({ col, id }));
      return { empty: docs.length === 0, docs };
    };
    return { get, limit: () => ({ get }) };
  };
  return {
    collection: (col: string) => ({
      doc: (id: string) => ({ col, id }),
      where: (f: string, _op: string, v: unknown) => query(col, f, v),
    }),
    runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      let wrote = false;
      return fn({
        get: async (r: Ref | { get: () => unknown }) => {
          if (wrote) throw new Error("lectura después de escritura");
          return "get" in r ? r.get() : docSnap(r);
        },
        set: (r: Ref, d: Doc, o?: { merge?: boolean }) => { wrote = true; apply(r, d, o?.merge ? store[r.col]?.[r.id] ?? {} : {}); },
        update: (r: Ref, d: Doc) => { wrote = true; apply(r, d, store[r.col][r.id]); },
      });
    },
  };
}

const charge = (note: string | undefined, pesos: number, extra: Doc = {}) => ({
  id: "evt_1", type: "payment_intent.succeeded", created: 1_798_493_844,
  data: { object: {
    id: "pi_1", amount_received: pesos * 100, payment_method_types: ["card_present"],
    metadata: note === undefined ? {} : { x_terminal_standalone_note: note }, ...extra,
  } },
}) as unknown as Stripe.Event;

const ticket = () => store.service_tickets.t1;
const saved = () => store.terminal_payments?.pi_1;

beforeEach(() => {
  store = {
    service_tickets: { t1: { ticketId: "SPM-0015", status: "completado", finalCost: 1000, totalPaid: 0, clientId: "c1" } },
    clients: { c1: { totalPaid: 50 } },
  };
  (getAdminDb as ReturnType<typeof vi.fn>).mockImplementation(fakeDb);
});

describe("parseTicketFolio", () => {
  it.each([
    ["SPM-0015", "SPM-0015"], ["spm 15", "SPM-0015"], ["Afinación spm0015 Juan", "SPM-0015"],
    ["SPM–0015", "SPM-0015"], ["SPM-0015 / spm-15", "SPM-0015"], ["SPM-12345", "SPM-12345"],
    ["", null], [undefined, null], ["prueba 15", null], ["SPM-0015 y SPM-0016", null],
  ])("%s → %s", (text, folio) => expect(parseTicketFolio(text)).toBe(folio));
});

describe("handleTapToPayEvent", () => {
  it("ignora pagos en línea y otros eventos", async () => {
    expect(await handleTapToPayEvent(charge("SPM-0015", 100, { payment_method_types: ["card"] }))).toBe(false);
    expect(await handleTapToPayEvent({ type: "invoice.paid" } as Stripe.Event)).toBe(false);
    expect(saved()).toBeUndefined();
  });

  it("marca pagado el ticket al cubrir el total", async () => {
    expect(await handleTapToPayEvent(charge("spm 15", 1000))).toBe(true);
    expect(ticket()).toMatchObject({ status: "pagado", totalPaid: 1000, paymentMethod: "stripe" });
    expect(ticket().payments).toEqual([expect.objectContaining({ type: "final", method: "stripe", amount: 1000, stripePaymentIntentId: "pi_1" })]);
    expect(store.clients.c1.totalPaid).toBe(1050);
    expect(saved()).toMatchObject({ status: "asignado", ticketId: "SPM-0015" });
  });

  it("registra un pago parcial sin cerrar el ticket", async () => {
    await handleTapToPayEvent(charge("SPM-0015", 400));
    expect(ticket()).toMatchObject({ status: "completado", totalPaid: 400 });
  });

  it("liquida el saldo restante con centavos", async () => {
    Object.assign(ticket(), { finalCost: 100.3, totalPaid: 100.1 });
    await handleTapToPayEvent(charge("SPM-0015", 0.2));
    expect(ticket()).toMatchObject({ status: "pagado", totalPaid: 100.3 });
  });

  it("no cierra un ticket sin costo final", async () => {
    delete ticket().finalCost;
    await handleTapToPayEvent(charge("SPM-0015", 400));
    expect(ticket()).toMatchObject({ status: "completado", totalPaid: 400 });
  });

  it("no registra dos veces el mismo cobro", async () => {
    await handleTapToPayEvent(charge("SPM-0015", 400));
    await handleTapToPayEvent(charge("SPM-0015", 400));
    expect(ticket().totalPaid).toBe(400);
    expect(store.clients.c1.totalPaid).toBe(450);
  });

  it("registra el pago aunque el cliente no exista", async () => {
    store.clients = {};
    await handleTapToPayEvent(charge("SPM-0015", 400));
    expect(ticket().totalPaid).toBe(400);
  });

  it.each([
    ["sin nota", undefined, 20, {}, "folio"],
    ["folio inexistente", "SPM-0999", 20, {}, "No existe"],
    ["mayor que el saldo", "SPM-0015", 1001, {}, "mayor que el saldo"],
    ["ya pagado", "SPM-0015", 20, { status: "pagado" }, "ya estaba pagado"],
    ["cancelado", "SPM-0015", 20, { status: "cancelado" }, "cancelado"],
  ])("deja sin asignar: %s", async (_n, note, amount, patch, reason) => {
    Object.assign(ticket(), patch);
    await handleTapToPayEvent(charge(note, amount));
    expect(saved()).toMatchObject({ status: "sin-asignar", amount, reason: expect.stringContaining(reason) });
    expect(ticket().totalPaid).toBe(0);
  });
});

describe("handlePaymentLinkEvent", () => {
  const link = (folio: string, extra: Doc = {}, type = "checkout.session.completed") => ({
    id: "evt_2", type, created: 1_798_493_844,
    data: { object: {
      id: "cs_1", mode: "payment", payment_link: "plink_1", payment_intent: "pi_1", payment_status: "paid",
      amount_total: 40000, metadata: {}, custom_fields: [{ key: "folio", type: "text", text: { value: folio } }], ...extra,
    } },
  }) as unknown as Stripe.Event;

  it("registra el pago en el ticket del folio, una sola vez", async () => {
    expect(await handlePaymentLinkEvent(link("spm 15"))).toBe(true);
    await handlePaymentLinkEvent(link("spm 15", {}, "checkout.session.async_payment_succeeded"));
    expect(ticket()).toMatchObject({ status: "completado", totalPaid: 400 });
    expect(ticket().payments).toEqual([expect.objectContaining({ note: "Link de pago", stripePaymentIntentId: "pi_1" })]);
  });

  it("deja sin asignar si el cliente escribe su nombre, y el staff lo asigna", async () => {
    await handlePaymentLinkEvent(link("Juan Pérez"));
    expect(await listUnassignedPayments()).toEqual([expect.objectContaining({ source: "Link de pago", note: "Juan Pérez" })]);
    await assignPayment("pi_1", "SPM-0015", "u1");
    expect(ticket().payments).toEqual([expect.objectContaining({ note: "Link de pago", registeredBy: "u1" })]);
  });

  it("espera a que se confirme un pago pendiente", async () => {
    expect(await handlePaymentLinkEvent(link("SPM-0015", { payment_status: "unpaid" }))).toBe(true);
    expect(ticket().totalPaid).toBe(0);
    await handlePaymentLinkEvent(link("SPM-0015", {}, "checkout.session.async_payment_succeeded"));
    expect(ticket().totalPaid).toBe(400);
  });

  it.each([
    ["pagos que no vienen de un link", { payment_link: null }],
    ["links del CRM", { metadata: { ticketId: "SPM-0015" } }],
    ["pedidos de la tienda", { metadata: { orderId: "ORD-1" } }],
    ["suscripciones", { mode: "subscription" }],
    ["links sin campo de folio", { custom_fields: [] }],
  ])("ignora %s", async (_n, extra) => {
    expect(await handlePaymentLinkEvent(link("SPM-0015", extra))).toBe(false);
    expect(ticket().totalPaid).toBe(0);
  });

  it("ignora otros eventos", async () => {
    expect(await handlePaymentLinkEvent({ type: "invoice.paid" } as Stripe.Event)).toBe(false);
  });
});

describe("cobros sin asignar", () => {
  beforeEach(() => handleTapToPayEvent(charge("", 400)));

  it("se listan y se asignan una sola vez", async () => {
    expect(await listUnassignedPayments()).toEqual([expect.objectContaining({ id: "pi_1", amount: 400 })]);
    await assignPayment("pi_1", "15", "u1");
    expect(ticket().totalPaid).toBe(400);
    expect(ticket().payments).toEqual([expect.objectContaining({ registeredBy: "u1" })]);
    expect(await listUnassignedPayments()).toEqual([]);
    await expect(assignPayment("pi_1", "15", "u1")).rejects.toThrow("ya se había resuelto");
    expect(ticket().totalPaid).toBe(400);
  });

  it("avisa si el folio no sirve y conserva el cobro", async () => {
    await expect(assignPayment("pi_1", "hola", "u1")).rejects.toThrow("folio válido");
    await expect(assignPayment("pi_1", "SPM-0999", "u1")).rejects.toThrow("No existe");
    await expect(assignPayment("pi_x", "15", "u1")).rejects.toThrow("No se encontró");
    expect(saved()?.status).toBe("sin-asignar");
  });

  it("se pueden marcar sin ticket", async () => {
    await dismissPayment("pi_1", "u1");
    expect(saved()?.status).toBe("sin-ticket");
    await expect(dismissPayment("pi_1", "u1")).rejects.toThrow("ya se había resuelto");
    await expect(dismissPayment("pi_x", "u1")).rejects.toThrow("No se encontró");
  });
});

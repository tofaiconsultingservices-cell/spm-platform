import { describe, it, expect, vi, beforeEach } from "vitest";
import { GET, POST } from "@/app/api/payments/terminal/route";
import { getRequestUser } from "@/lib/auth-request";
import { assignPayment, dismissPayment, listUnassignedPayments, TapToPayError } from "@/lib/payments/tap-to-pay";

vi.mock("@/lib/auth-request", () => ({ getRequestUser: vi.fn() }));
vi.mock("@/lib/payments/tap-to-pay", () => ({
  TapToPayError: class extends Error {},
  assignPayment: vi.fn(), dismissPayment: vi.fn(), listUnassignedPayments: vi.fn(),
}));

const as = (role: string | null) => vi.mocked(getRequestUser).mockResolvedValue(role ? { uid: "u1", role } as never : null);
const post = (body: unknown) =>
  POST(new Request("http://localhost/api/payments/terminal", { method: "POST", body: JSON.stringify(body) }) as never);

beforeEach(() => { vi.clearAllMocks(); as("operador"); });

describe("/api/payments/terminal", () => {
  it.each([null, "viewer", "mecanico"])("rechaza a %s", async role => {
    as(role);
    expect((await GET({} as never)).status).toBe(403);
    expect((await post({ paymentId: "pi_1", action: "dismiss" })).status).toBe(403);
    expect(dismissPayment).not.toHaveBeenCalled();
  });

  it("lista, asigna y descarta", async () => {
    vi.mocked(listUnassignedPayments).mockResolvedValue([]);
    expect(await (await GET({} as never)).json()).toEqual({ payments: [] });
    expect((await post({ paymentId: "pi_1", action: "assign", ticketId: "SPM-0015" })).status).toBe(200);
    expect(assignPayment).toHaveBeenCalledWith("pi_1", "SPM-0015", "u1");
    expect((await post({ paymentId: "pi_1", action: "dismiss" })).status).toBe(200);
    expect(dismissPayment).toHaveBeenCalledWith("pi_1", "u1");
  });

  it("valida la petición", async () => {
    expect((await post({ paymentId: "../x", action: "dismiss" })).status).toBe(400);
    expect((await post({ paymentId: "pi_1", action: "otra" })).status).toBe(400);
    expect((await post(null)).status).toBe(400);
  });

  it("muestra los errores del operador y oculta los internos", async () => {
    vi.mocked(assignPayment).mockRejectedValueOnce(new TapToPayError("No existe el ticket"));
    const res = await post({ paymentId: "pi_1", action: "assign", ticketId: "SPM-9" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("No existe el ticket");
    vi.mocked(assignPayment).mockRejectedValueOnce(new Error("secreto interno"));
    const bad = await post({ paymentId: "pi_1", action: "assign", ticketId: "SPM-9" });
    expect(bad.status).toBe(500);
    expect((await bad.json()).error).not.toContain("secreto");
  });
});

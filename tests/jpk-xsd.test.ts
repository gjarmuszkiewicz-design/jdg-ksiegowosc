import { describe, expect, it } from "vitest";
import { buildJpkV7M } from "../src/lib/jpk";
import { demoData } from "../src/store/demo";
import { validateJpkV7M } from "../server/xmlValidate";

describe("JPK_V7M(3) z aplikacji", () => {
  it("przechodzi oficjalny schemat MF (wzór 14090) dla każdego miesiąca danych przykładowych", async () => {
    const d = demoData();
    const months = [...new Set(d.invoices.map((i) => (i.saleDate || i.issueDate).slice(0, 7)))].sort();
    expect(months.length).toBeGreaterThan(0);
    for (const m of months) {
      const r = buildJpkV7M(d.company, d.invoices, d.costs, m);
      expect({ m, err: await validateJpkV7M(r.xml) }).toEqual({ m, err: null });
    }
  });
});

describe("JPK_V7M(3) — przypadki szczególne", () => {
  it("kilka stawek, nabywca bez NIP, koszty z odliczeniem 50%", async () => {
    const d = demoData();
    const base = d.invoices.find((i) => i.status !== "szkic")!;
    const mixed = {
      ...base,
      id: "mix",
      number: "FV/99/03/2026",
      issueDate: "2026-03-10",
      saleDate: "2026-03-10",
      ksef: { status: "brak" as const },
      buyer: { ...base.buyer, nip: "", isCompany: false, name: "Jan Kowalski" },
      items: [
        { id: "a", name: "A", qty: 1, unit: "szt.", netPrice: 100, vatRate: "23" as const },
        { id: "b", name: "B", qty: 1, unit: "szt.", netPrice: 50, vatRate: "8" as const },
        { id: "c", name: "C", qty: 1, unit: "szt.", netPrice: 20, vatRate: "5" as const },
        { id: "d", name: "D", qty: 1, unit: "szt.", netPrice: 10, vatRate: "zw" as const },
      ],
    };
    const cost = { ...d.costs[0], id: "k", date: "2026-03-05", vatDate: "2026-03-06", net: 200, vat: 46, vatRate: "23" as const, vatDeduction: "polowa" as const };
    const r = buildJpkV7M(d.company, [mixed], [cost], "2026-03");
    expect(r.salesRows).toBe(1);
    expect(await validateJpkV7M(r.xml)).toBeNull();
  });
});

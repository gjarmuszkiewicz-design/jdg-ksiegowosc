import { describe, expect, it } from "vitest";
import { yearSummary, zusSocialForMonth, zusStageDays } from "../src/lib/tax";
import { emptyCompany } from "../src/store/useStore";
import type { Company, Invoice } from "../src/lib/types";

// Jak u użytkownika: start 18.03.2026, ulga na start 6 mies., od 18.09 preferencyjny bez chorobowej, liniowy
const company: Company = {
  ...emptyCompany, onboarded: true, taxForm: "liniowy", vatStatus: "czynny", startDate: "2026-03-18", chorobowa: false, zusStage: "preferencyjny",
  zusPeriods: [{ stage: "ulga_na_start", from: "2026-03-18" }, { stage: "preferencyjny", from: "2026-09-18" }],
};

describe("ZUS po uldze na start (przykład z września–listopada 2026)", () => {
  it("wrzesień: preferencyjny tylko za 13 z 30 dni = 182,37 zł; od października pełny miesiąc 420,86 zł", () => {
    expect(zusStageDays(company, "2026-09")).toEqual([{ stage: "ulga_na_start", days: 17, of: 30 }, { stage: "preferencyjny", days: 13, of: 30 }]);
    expect(zusSocialForMonth(company, "2026-09")).toBe(182.37);
    expect(zusSocialForMonth(company, "2026-10")).toBe(420.86);
    expect(zusSocialForMonth(company, "2026-08")).toBe(0);
  });

  it("zdrowotna = max(432,54 zł; 4,9% dochodu z poprzedniego miesiąca), dochód pomniejszony o zapłacone społeczne", () => {
    // dochód netto (bez kosztów): sierpień 8000, wrzesień 9191,22 + 0 (społeczne za sierpień = 0), październik 13 028,49 − 182,37 (za wrzesień)
    const inv = (month: string, net: number): Invoice => ({
      id: month, number: month, issueDate: `${month}-10`, saleDate: `${month}-10`, dueDate: `${month}-20`, place: "", paymentMethod: "przelew",
      buyer: { name: "K", nip: "", address: { street: "", postalCode: "", city: "", country: "PL" }, email: "", isCompany: false },
      items: [{ id: "a", name: "x", qty: 1, unit: "usł.", netPrice: net, vatRate: "23" }], notes: "", status: "wystawiona", ksef: { status: "brak" }, createdAt: "",
    });
    const s = yearSummary({ company, invoices: [inv("2026-08", 8000), inv("2026-09", 9191.22), inv("2026-10", 13028.49)], costs: [], assets: [] } as never, 2026);
    const [sep, oct, nov] = [s[8], s[9], s[10]];
    expect(sep.health).toBe(432.54); // 4,9% × 8000 = 392 < minimum
    expect(oct.healthBase).toBe(9191.22);
    expect(oct.health).toBe(450.37);
    expect(nov.healthBase).toBe(12846.12); // 13 028,49 − 182,37 zapłaconych w październiku społecznych za wrzesień
    expect(nov.health).toBe(629.46);
  });
});

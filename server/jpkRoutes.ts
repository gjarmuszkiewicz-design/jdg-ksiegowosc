import { createHash, randomUUID } from "node:crypto";
import express, { type Response } from "express";
import type { Company } from "../src/lib/types";
import type { AuthedRequest } from "./auth";
import { JpkGatewayError, jpkStatus, prepareUpload, sendJpk, statusKind, type JpkEnv } from "./jpkGateway";
import type { JpkSubmission, Storage } from "./storage";
import { validateJpkV7M } from "./xmlValidate";

/** Środowisko bramki: domyślnie testowe — produkcję trzeba włączyć świadomie (JPK_ENV=prod) */
export const JPK_ENV: JpkEnv = process.env.JPK_ENV === "prod" ? "prod" : "test";
const PER_DAY = 10;

const sends = new Map<string, number[]>();
function overLimit(userId: string) {
  const now = Date.now();
  const list = (sends.get(userId) ?? []).filter((t) => now - t < 86400_000);
  if (list.length >= PER_DAY) return true;
  list.push(now);
  sends.set(userId, list);
  return false;
}

const pick = (xml: string, tag: string) => xml.match(new RegExp(`<(?:\\w+:)?${tag}(?:\\s[^>]*)?>([^<]*)</`))?.[1]?.trim() ?? "";
const publicView = ({ upo, userId: _u, ...j }: JpkSubmission) => ({ ...j, hasUpo: Boolean(upo) });

export function jpkRouter(storage: Storage) {
  const r = express.Router();

  r.get("/config", (_req, res) => res.json({ ok: true, env: JPK_ENV }));

  r.get("/submissions", async (req: AuthedRequest, res) => {
    const list = await storage.listJpkSubmissions(req.user!.id);
    res.json({ ok: true, env: JPK_ENV, submissions: list.map(publicView) });
  });

  r.post("/send", async (req: AuthedRequest, res: Response) => {
    const userId = req.user!.id;
    const { xml, period, purpose, income, totals } = (req.body ?? {}) as { xml?: string; period?: string; purpose?: number; income?: number; totals?: JpkSubmission["totals"] };
    if (!xml || !period || !/^\d{4}-\d{2}$/.test(period)) return res.status(400).json({ ok: false, message: "Brak pliku JPK lub okresu." });
    if (purpose !== 1 && purpose !== 2) return res.status(400).json({ ok: false, message: "Wybierz: złożenie albo korekta." });
    if (typeof income !== "number" || !Number.isFinite(income) || income < 0) return res.status(400).json({ ok: false, message: "Podaj kwotę przychodu (0, jeśli nie składałeś zeznania)." });

    const state = (await storage.getState(userId))?.state as { company?: Company } | undefined;
    const company = state?.company;
    if (!company?.nip || !company.firstName || !company.lastName || !company.birthDate)
      return res.status(400).json({ ok: false, message: "Uzupełnij w ustawieniach: NIP, imię, nazwisko i datę urodzenia — to dane autoryzujące." });
    if (company.vatStatus === "zwolniony") return res.status(400).json({ ok: false, message: "Podatnik zwolniony z VAT nie składa JPK_V7M." });

    // plik musi dotyczyć tej firmy, tego okresu i celu
    const nip = company.nip.replace(/\D/g, "");
    const [y, m] = period.split("-");
    if (pick(xml, "NIP") !== nip) return res.status(400).json({ ok: false, message: "NIP w pliku JPK nie zgadza się z NIP firmy." });
    if (pick(xml, "Rok") !== y || Number(pick(xml, "Miesiac")) !== Number(m)) return res.status(400).json({ ok: false, message: "Okres w pliku JPK nie zgadza się z wybranym miesiącem." });
    if (pick(xml, "CelZlozenia") !== String(purpose)) return res.status(400).json({ ok: false, message: "Cel złożenia w pliku nie zgadza się z wybranym (złożenie / korekta)." });

    const errors = await validateJpkV7M(xml);
    if (errors === undefined) return res.status(500).json({ ok: false, message: "Na serwerze brakuje walidatora XML (xmllint) — wysyłka wstrzymana." });
    if (errors) return res.status(422).json({ ok: false, message: "Plik JPK nie przechodzi schematu JPK_V7M(3) Ministerstwa Finansów.", errors });

    const all = await storage.listJpkSubmissions(userId);
    const same = all.filter((s) => s.env === JPK_ENV && s.period === period);
    if (same.some((s) => s.state === "wysylanie" || s.state === "w_toku")) return res.status(409).json({ ok: false, message: "Poprzednia wysyłka za ten miesiąc jest jeszcze przetwarzana — sprawdź jej status." });
    if (purpose === 1 && same.some((s) => s.state === "przyjety")) return res.status(409).json({ ok: false, message: "JPK za ten miesiąc został już przyjęty. Zmiany wyślij jako korektę." });
    if (overLimit(userId)) return res.status(429).json({ ok: false, message: `Limit ${PER_DAY} wysyłek dziennie.` });

    const now = new Date().toISOString();
    const fileName = `JPK_V7M_${y}_${m}_${Date.now()}.xml`;
    const sub: JpkSubmission = {
      id: randomUUID(),
      userId,
      env: JPK_ENV,
      period,
      purpose,
      fileName,
      sha256: createHash("sha256").update(xml, "utf8").digest("base64"),
      totals,
      state: "wysylanie",
      createdAt: now,
      updatedAt: now,
    };
    await storage.saveJpkSubmission(sub);
    try {
      const prepared = prepareUpload(xml, {
        env: JPK_ENV,
        fileName,
        systemCode: "JPK_V7M (3)",
        schemaVersion: "1-0E",
        auth: { nip, firstName: company.firstName, lastName: company.lastName, birthDate: company.birthDate, income },
      });
      sub.referenceNumber = await sendJpk(prepared, JPK_ENV);
      sub.state = "w_toku";
      sub.statusText = "Wysłano — trwa weryfikacja w Ministerstwie Finansów.";
    } catch (e) {
      sub.state = "blad";
      sub.statusCode = e instanceof JpkGatewayError ? e.code : undefined;
      const cause = (e as { cause?: { code?: string; message?: string } }).cause;
      sub.statusText = e instanceof JpkGatewayError ? e.message : `Brak połączenia z bramką MF (${cause?.code || cause?.message || (e as Error).message}) — spróbuj ponownie za chwilę.`;
      console.error("[jpk]", e);
    }
    sub.updatedAt = new Date().toISOString();
    await storage.saveJpkSubmission(sub);
    res.status(sub.state === "blad" ? 502 : 200).json({ ok: sub.state !== "blad", submission: publicView(sub), message: sub.statusText });
  });

  r.post("/submissions/:id/refresh", async (req: AuthedRequest, res) => {
    const sub = await storage.getJpkSubmission(req.params.id);
    if (!sub || sub.userId !== req.user!.id) return res.status(404).json({ ok: false, message: "Nie ma takiej wysyłki." });
    if (!sub.referenceNumber) return res.json({ ok: true, submission: publicView(sub) });
    try {
      const st = await jpkStatus(sub.referenceNumber, sub.env);
      sub.statusCode = st.code;
      sub.statusText = [st.description, st.details && st.code !== 200 ? st.details : ""].filter(Boolean).join(" — ");
      sub.state = statusKind(st.code);
      if (st.upo) sub.upo = st.upo;
      sub.updatedAt = new Date().toISOString();
      await storage.saveJpkSubmission(sub);
      res.json({ ok: true, submission: publicView(sub) });
    } catch (e) {
      res.status(502).json({ ok: false, message: e instanceof JpkGatewayError ? e.message : `Brak połączenia z bramką MF: ${(e as Error).message}` });
    }
  });

  r.get("/submissions/:id/upo", async (req: AuthedRequest, res) => {
    const sub = await storage.getJpkSubmission(req.params.id);
    if (!sub || sub.userId !== req.user!.id || !sub.upo) return res.status(404).json({ ok: false, message: "UPO nie jest jeszcze dostępne." });
    res.type("application/xml").setHeader("Content-Disposition", `attachment; filename="UPO_JPK_V7M_${sub.period}_${sub.referenceNumber}.xml"`);
    res.send(sub.upo);
  });

  return r;
}

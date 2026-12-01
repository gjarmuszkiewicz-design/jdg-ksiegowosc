import clsx from "clsx";
import { CheckCircle2, Clock3, Download, Loader2, RefreshCw, Send, XCircle } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { JpkResult } from "@/lib/jpk";
import { pln } from "@/lib/money";
import { monthLabel } from "@/lib/tax";
import type { Company } from "@/lib/types";
import { Badge, Button, Card, CardHeader, Field, Modal, Tip } from "./ui";

export interface JpkSubmissionView {
  id: string;
  env: "test" | "prod";
  period: string;
  purpose: 1 | 2;
  referenceNumber?: string;
  totals?: { salesVat: number; purchaseVat: number; due: number; carry: number };
  statusCode?: number;
  statusText?: string;
  state: "wysylanie" | "w_toku" | "przyjety" | "odrzucony" | "blad";
  hasUpo: boolean;
  createdAt: string;
  updatedAt: string;
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: "same-origin", headers: { "Content-Type": "application/json" }, ...init });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw Object.assign(new Error(data.message || `Błąd ${res.status}`), { errors: data.errors as string[] | undefined });
  return data as T;
}

const INCOME_KEY = (year: number) => `jdg-jpk-kwota-${year}`;
const readIncome = (year: number) => {
  try {
    return localStorage.getItem(INCOME_KEY(year)) ?? "";
  } catch {
    return "";
  }
};

export const envLabel = (env: "test" | "prod") => (env === "prod" ? "PRODUKCJA" : "TEST");

/** Okno wysyłki JPK_V7M do bramki Ministerstwa Finansów (podpis danymi autoryzującymi) */
export function JpkSendModal({ open, onClose, period, company, build, onSent }: { open: boolean; onClose: () => void; period: string; company: Company; build: (purpose: 1 | 2) => JpkResult; onSent: () => void }) {
  const authYear = new Date().getFullYear() - 2;
  const [env, setEnv] = useState<"test" | "prod" | null>(null);
  const [purpose, setPurpose] = useState<1 | 2>(1);
  const [income, setIncome] = useState(() => readIncome(authYear));
  const [remember, setRemember] = useState(() => readIncome(authYear) !== "");
  const [confirmed, setConfirmed] = useState(false);
  const [state, setState] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const [msg, setMsg] = useState("");
  const [errors, setErrors] = useState<string[]>([]);

  useEffect(() => {
    if (open) call<{ env: "test" | "prod" }>("/api/jpk/config").then((r) => setEnv(r.env)).catch(() => setEnv(null));
    if (open) {
      setState("idle");
      setConfirmed(false);
      setErrors([]);
    }
  }, [open]);

  const amount = Number(income.replace(/\s/g, "").replace(",", "."));
  const valid = income.trim() !== "" && Number.isFinite(amount) && amount >= 0 && confirmed;

  const send = async () => {
    setState("sending");
    setErrors([]);
    try {
      if (remember) localStorage.setItem(INCOME_KEY(authYear), income);
      else localStorage.removeItem(INCOME_KEY(authYear));
    } catch {
      /* brak localStorage */
    }
    try {
      const jpk = build(purpose);
      const r = await call<{ message: string }>("/api/jpk/send", { method: "POST", body: JSON.stringify({ xml: jpk.xml, period, purpose, income: amount, totals: jpk.totals }) });
      setState("sent");
      setMsg(r.message);
      onSent();
    } catch (e) {
      setState("error");
      setMsg((e as Error).message);
      setErrors((e as { errors?: string[] }).errors ?? []);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Wyślij JPK_V7M za ${monthLabel(period)}`}
      footer={
        state === "sent" ? (
          <Button onClick={onClose}>Gotowe</Button>
        ) : (
          <>
            <Button variant="secondary" onClick={onClose}>Anuluj</Button>
            <Button icon={state === "sending" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} disabled={!valid || state === "sending"} onClick={send}>
              {state === "sending" ? "Wysyłanie…" : env === "prod" ? "Wyślij do urzędu skarbowego" : "Wyślij (środowisko testowe)"}
            </Button>
          </>
        )
      }
    >
      {state === "sent" ? (
        <Tip tone="success" title="Wysłano">{msg} Status i UPO zobaczysz w sekcji „Wysyłki JPK” — sprawdzamy go automatycznie.</Tip>
      ) : (
        <div className="space-y-4">
          {env === "test" && (
            <Tip tone="info" title="Tryb testowy">
              Plik trafi na <b>bramkę testową</b> Ministerstwa Finansów — nie jest to złożenie deklaracji. Służy do sprawdzenia, czy wszystko działa. Wysyłkę do urzędu włączysz zmienną <code>JPK_ENV=prod</code> na serwerze.
            </Tip>
          )}
          {env === "prod" && (
            <Tip tone="warning" title="Wysyłka do urzędu skarbowego">To prawdziwe złożenie JPK_VAT z deklaracją VAT-7 za {monthLabel(period)}. Po przyjęciu zmiany składa się tylko korektą.</Tip>
          )}
          <div>
            <span className="label">Cel złożenia</span>
            <div className="inline-flex rounded-xl bg-slate-100 p-1 text-sm">
              {([1, 2] as const).map((p) => (
                <button key={p} type="button" onClick={() => setPurpose(p)} className={clsx("rounded-lg px-3 py-1.5 font-medium", purpose === p ? "bg-white text-brand-700 shadow-sm" : "text-slate-500")}>
                  {p === 1 ? "Złożenie" : "Korekta"}
                </button>
              ))}
            </div>
          </div>
          <div className="rounded-xl bg-slate-50 p-3 text-sm">
            <div className="mb-1 font-semibold">Podpis danymi autoryzującymi</div>
            <div className="text-slate-600">
              {company.firstName} {company.lastName} · NIP {company.nip} · ur. {company.birthDate}
            </div>
          </div>
          <Field
            label={`Przychód z zeznania PIT za ${authYear} r.`}
            hint={`Kwota przychodu z Twojego zeznania rocznego za ${authYear} r. (np. PIT-37 poz. „Przychód” razem, PIT-36, PIT-36L, PIT-28). Jeśli nie składałeś zeznania za ${authYear} r., wpisz 0.`}
          >
            <input className="input" inputMode="decimal" value={income} onChange={(e) => setIncome(e.target.value)} placeholder="np. 85432.10" aria-label="Kwota przychodu" />
          </Field>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Zapamiętaj kwotę na tym urządzeniu
          </label>
          <label className="flex items-start gap-2 rounded-xl border border-slate-200 p-3 text-sm">
            <input type="checkbox" className="mt-0.5" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
            <span>Sprawdziłem sprzedaż i zakupy za {monthLabel(period)} i potwierdzam, że dane w pliku są zgodne z prawdą.</span>
          </label>
          {state === "error" && (
            <Tip tone="warning" title="Nie wysłano">
              {msg}
              {errors.length > 0 && <ul className="mt-1 list-disc pl-5 text-xs">{errors.map((e) => <li key={e}>{e}</li>)}</ul>}
            </Tip>
          )}
        </div>
      )}
    </Modal>
  );
}

const stateBadge = (s: JpkSubmissionView) => {
  if (s.state === "przyjety") return <Badge tone="green"><CheckCircle2 className="h-3 w-3" /> przyjęty</Badge>;
  if (s.state === "odrzucony") return <Badge tone="red"><XCircle className="h-3 w-3" /> odrzucony</Badge>;
  if (s.state === "blad") return <Badge tone="red">błąd wysyłki</Badge>;
  return <Badge tone="amber"><Clock3 className="h-3 w-3" /> w trakcie</Badge>;
};

/** Historia wysyłek z automatycznym sprawdzaniem statusu */
export function JpkSubmissions({ reloadKey }: { reloadKey: number }) {
  const [list, setList] = useState<JpkSubmissionView[] | null>(null);
  const [env, setEnv] = useState<"test" | "prod">("test");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(() => {
    call<{ submissions: JpkSubmissionView[]; env: "test" | "prod" }>("/api/jpk/submissions")
      .then((r) => { setList(r.submissions); setEnv(r.env); })
      .catch((e) => setError((e as Error).message));
  }, []);
  useEffect(load, [load, reloadKey]);

  const refresh = useCallback(async (id: string) => {
    setBusy(id);
    try {
      const r = await call<{ submission: JpkSubmissionView }>(`/api/jpk/submissions/${id}/refresh`, { method: "POST" });
      setList((l) => l?.map((s) => (s.id === id ? r.submission : s)) ?? l);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy("");
  }, []);

  // wysyłki w trakcie sprawdzamy co 20 s (UPO zwykle jest po kilku minutach)
  useEffect(() => {
    const pending = list?.filter((s) => s.state === "w_toku") ?? [];
    if (!pending.length) return;
    const t = setInterval(() => pending.forEach((s) => void refresh(s.id)), 20_000);
    return () => clearInterval(t);
  }, [list, refresh]);

  if (!list) return null;
  return (
    <Card>
      <CardHeader title="Wysyłki JPK" subtitle={`Bramka Ministerstwa Finansów — ${envLabel(env)}`} action={<Button size="sm" variant="ghost" icon={<RefreshCw className="h-4 w-4" />} onClick={load}>Odśwież</Button>} />
      {error && <div className="px-5 pt-3"><Tip tone="warning">{error}</Tip></div>}
      {list.length === 0 ? (
        <p className="p-5 text-sm text-slate-500">Nie wysłano jeszcze żadnego pliku. Wygeneruj JPK_V7M i kliknij „Wyślij do urzędu”.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr><th className="px-4 py-2">Okres</th><th className="px-4 py-2">Cel</th><th className="px-4 py-2">Wysłano</th><th className="px-4 py-2 text-right">VAT do zapłaty</th><th className="px-4 py-2">Status</th><th className="px-4 py-2" /></tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {list.map((s) => (
                <tr key={s.id}>
                  <td className="px-4 py-2 font-medium">{monthLabel(s.period)} {s.env === "test" && <Badge>test</Badge>}</td>
                  <td className="px-4 py-2">{s.purpose === 1 ? "złożenie" : "korekta"}</td>
                  <td className="whitespace-nowrap px-4 py-2 text-slate-500">{new Date(s.createdAt).toLocaleString("pl-PL")}</td>
                  <td className="px-4 py-2 text-right">{s.totals ? pln(s.totals.due) : "—"}</td>
                  <td className="px-4 py-2">
                    {stateBadge(s)}
                    {s.statusText && <div className="mt-0.5 max-w-md text-xs text-slate-500">{s.statusCode ? `${s.statusCode}: ` : ""}{s.statusText}</div>}
                    {s.referenceNumber && <div className="font-mono text-[11px] text-slate-400">nr ref. {s.referenceNumber}</div>}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2 text-right">
                    {s.hasUpo && (
                      <a className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-sm font-semibold text-brand-700 hover:bg-brand-50" href={`/api/jpk/submissions/${s.id}/upo`}>
                        <Download className="h-4 w-4" /> UPO
                      </a>
                    )}
                    {s.referenceNumber && s.state !== "przyjety" && (
                      <Button size="sm" variant="ghost" icon={busy === s.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} onClick={() => refresh(s.id)}>Status</Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

import { constants, createCipheriv, createHash, publicEncrypt, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { zip } from "./zip";

/**
 * Wysyłka JPK_V7M przez bramkę JPK Ministerstwa Finansów (e-Dokumenty, REST),
 * zgodnie ze „Specyfikacją interfejsów usług JPK” w wersji 5.6.0:
 * plik XML → ZIP (DEFLATE) → AES-256-CBC (losowy klucz) → klucz zaszyfrowany RSA certyfikatem MF →
 * InitUploadSigned (metadane + dane autoryzujące) → Put Blob do Azure → FinishUpload → Status (UPO).
 */

export type JpkEnv = "test" | "prod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE: Record<JpkEnv, string> = { test: "https://test-e-dokumenty.mf.gov.pl", prod: "https://e-dokumenty.mf.gov.pl" };
// Certyfikaty klucza publicznego MF (podatki.gov.pl → JPK_VAT z deklaracją → Pliki do pobrania), ważne do 07.07.2027
const CERT: Record<JpkEnv, string> = { test: path.join(__dirname, "certs", "jpk-test.pem"), prod: path.join(__dirname, "certs", "jpk-prod.pem") };

const API_VERSION = "01.02.01.20160617";
const PART_SIZE = 60 * 1024 * 1024;

/** Dane autoryzujące (podpis kwotą przychodu) — tylko dla podatnika będącego osobą fizyczną */
export interface AuthData {
  nip: string;
  firstName: string;
  lastName: string;
  birthDate: string;
  /** Przychód z zeznania PIT za rok o dwa lata wcześniejszy niż rok wysyłki (0, gdy nie było zeznania) */
  income: number;
}

export interface PreparedUpload {
  initUpload: string;
  parts: { fileName: string; data: Buffer; md5: string }[];
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function aes(data: Buffer, key: Buffer, iv: Buffer) {
  const c = createCipheriv("aes-256-cbc", key, iv); // dopełnienie PKCS#7 jest domyślne
  return Buffer.concat([c.update(data), c.final()]);
}

export function authDataXml(a: AuthData) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<podp:DaneAutoryzujace xmlns:podp="http://e-deklaracje.mf.gov.pl/Repozytorium/Definicje/Podpis/">
  <podp:NIP>${esc(a.nip.replace(/\D/g, ""))}</podp:NIP>
  <podp:ImiePierwsze>${esc(a.firstName.trim())}</podp:ImiePierwsze>
  <podp:Nazwisko>${esc(a.lastName.trim())}</podp:Nazwisko>
  <podp:DataUrodzenia>${esc(a.birthDate)}</podp:DataUrodzenia>
  <podp:Kwota>${(Math.round(a.income * 100) / 100).toFixed(2)}</podp:Kwota>
</podp:DaneAutoryzujace>`;
}

/** Przygotowanie paczki: kompresja, szyfrowanie i plik metadanych InitUpload */
export function prepareUpload(xml: string, opts: { env: JpkEnv; fileName: string; systemCode: string; schemaVersion: string; auth: AuthData; key?: Buffer; iv?: Buffer }): PreparedUpload {
  const doc = Buffer.from(xml, "utf8");
  const key = opts.key ?? randomBytes(32);
  const iv = opts.iv ?? randomBytes(16);
  const archive = zip([{ name: opts.fileName, data: doc }], { deflate: true });
  const parts: PreparedUpload["parts"] = [];
  for (let i = 0, n = 1; i < archive.length; i += PART_SIZE, n++) {
    const data = aes(archive.subarray(i, i + PART_SIZE), key, iv);
    parts.push({ fileName: `${opts.fileName}.zip.${String(n).padStart(3, "0")}.aes`, data, md5: createHash("md5").update(data).digest("base64") });
  }
  const cert = fs.readFileSync(CERT[opts.env]);
  const encKey = publicEncrypt({ key: cert, padding: constants.RSA_PKCS1_PADDING }, key).toString("base64");
  const authData = aes(Buffer.from(authDataXml(opts.auth), "utf8"), key, iv).toString("base64");

  const initUpload = `<?xml version="1.0" encoding="UTF-8"?>
<InitUpload xmlns="http://e-dokumenty.mf.gov.pl" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <DocumentType>JPK</DocumentType>
  <Version>${API_VERSION}</Version>
  <EncryptionKey algorithm="RSA" mode="ECB" padding="PKCS#1" encoding="Base64">${encKey}</EncryptionKey>
  <DocumentList>
    <Document>
      <FormCode systemCode="${esc(opts.systemCode)}" schemaVersion="${esc(opts.schemaVersion)}">JPK_VAT</FormCode>
      <FileName>${esc(opts.fileName)}</FileName>
      <ContentLength>${doc.length}</ContentLength>
      <HashValue algorithm="SHA-256" encoding="Base64">${createHash("sha256").update(doc).digest("base64")}</HashValue>
      <FileSignatureList filesNumber="${parts.length}">
        <Packaging>
          <SplitZip type="split" mode="zip"/>
        </Packaging>
        <Encryption>
          <AES size="256" block="16" mode="CBC" padding="PKCS#7">
            <IV bytes="16" encoding="Base64">${iv.toString("base64")}</IV>
          </AES>
        </Encryption>
${parts
  .map(
    (p, i) => `        <FileSignature>
          <OrdinalNumber>${i + 1}</OrdinalNumber>
          <FileName>${esc(p.fileName)}</FileName>
          <ContentLength>${p.data.length}</ContentLength>
          <HashValue algorithm="MD5" encoding="Base64">${p.md5}</HashValue>
        </FileSignature>`,
  )
  .join("\n")}
      </FileSignatureList>
    </Document>
  </DocumentList>
  <AuthData>${authData}</AuthData>
</InitUpload>`;
  return { initUpload, parts };
}

export class JpkGatewayError extends Error {
  constructor(message: string, public code?: number, public step?: string) {
    super(message);
  }
}

async function readError(res: Response, step: string): Promise<never> {
  const text = await res.text().catch(() => "");
  let msg = text.slice(0, 400);
  let code: number | undefined;
  try {
    const j = JSON.parse(text);
    msg = [j.Message, ...(Array.isArray(j.Errors) ? j.Errors : j.Errors ? [j.Errors] : [])].filter(Boolean).join(" — ");
    code = typeof j.Code === "number" ? j.Code : undefined;
  } catch {
    /* odpowiedź nie jest JSON-em (np. błąd Azure w XML) */
  }
  throw new JpkGatewayError(`${step}: ${msg || `HTTP ${res.status}`}`, code ?? res.status, step);
}

interface InitResponse {
  ReferenceNumber: string;
  TimeoutInSec: number;
  RequestToUploadFileList: { BlobName: string; FileName: string; Url: string; Method: string; HeaderList: { Key: string; Value: string }[] }[];
}

/** Pełna wysyłka; zwraca numer referencyjny do sprawdzania statusu */
export async function sendJpk(prepared: PreparedUpload, env: JpkEnv) {
  const init = await fetch(`${BASE[env]}/api/Storage/InitUploadSigned`, { method: "POST", headers: { "Content-Type": "application/xml" }, body: prepared.initUpload });
  if (!init.ok) await readError(init, "InitUploadSigned");
  const session = (await init.json()) as InitResponse;

  for (const req of session.RequestToUploadFileList) {
    const part = prepared.parts.find((p) => p.fileName === req.FileName);
    if (!part) throw new JpkGatewayError(`Bramka poprosiła o nieznany plik ${req.FileName}`, undefined, "PutBlob");
    const headers = Object.fromEntries(req.HeaderList.map((h) => [h.Key, h.Value]));
    const put = await fetch(req.Url, { method: req.Method || "PUT", headers, body: new Uint8Array(part.data) });
    if (!put.ok) await readError(put, "Put Blob");
  }

  const finish = await fetch(`${BASE[env]}/api/Storage/FinishUpload`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ReferenceNumber: session.ReferenceNumber, AzureBlobNameList: session.RequestToUploadFileList.map((r) => r.BlobName) }),
  });
  if (!finish.ok) await readError(finish, "FinishUpload");
  return session.ReferenceNumber;
}

export interface JpkStatus {
  code: number;
  description: string;
  details?: string;
  upo?: string;
  timestamp?: string;
}

export async function jpkStatus(referenceNumber: string, env: JpkEnv): Promise<JpkStatus> {
  const res = await fetch(`${BASE[env]}/api/Storage/Status/${encodeURIComponent(referenceNumber)}`);
  if (!res.ok) await readError(res, "Status");
  const j = (await res.json()) as { Code: number | string; Description: string; Details?: string; Upo?: string; Timestamp?: string };
  return { code: Number(j.Code), description: j.Description, details: j.Details || undefined, upo: j.Upo || undefined, timestamp: j.Timestamp };
}

/** Kody 1xx i 3xx — przetwarzanie trwa; 200 — przyjęto (UPO); 4xx i 300 (zły numer referencyjny) — odrzucono */
export const statusKind = (code: number) => (code === 200 ? "przyjety" : code >= 400 || code === 300 ? "odrzucony" : "w_toku");

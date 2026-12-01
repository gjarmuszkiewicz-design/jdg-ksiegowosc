import { execFileSync } from "node:child_process";
import { createDecipheriv, createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildJpkV7M } from "../src/lib/jpk";
import { demoData } from "../src/store/demo";
import { authDataXml, prepareUpload, statusKind } from "../server/jpkGateway";

const d = demoData();
const xml = buildJpkV7M(d.company, d.invoices, d.costs, "2026-01").xml;
const key = Buffer.alloc(32, 7);
const iv = Buffer.alloc(16, 3);
const auth = { nip: "526-025-02-74", firstName: "Anna", lastName: "Kowalska", birthDate: "1990-05-12", income: 85432.1 };
const p = prepareUpload(xml, { env: "test", fileName: "JPK_V7M_2026_01.xml", systemCode: "JPK_V7M (3)", schemaVersion: "1-0E", auth, key, iv });
const decrypt = (b: Buffer) => {
  const c = createDecipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([c.update(b), c.final()]);
};
const tag = (name: string) => p.initUpload.match(new RegExp(`<${name}[^>]*>([^<]*)</${name}>`))?.[1];

describe("paczka do bramki JPK", () => {
  it("odszyfrowana i rozpakowana część to dokładnie plik JPK (ZIP z DEFLATE)", () => {
    expect(p.parts).toHaveLength(1);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jpkz-"));
    const zipFile = path.join(dir, "a.zip");
    fs.writeFileSync(zipFile, decrypt(p.parts[0].data));
    const out = execFileSync("python3", ["-I", "-c", "import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);i=z.infolist()[0];print(i.filename, i.compress_type);sys.stdout.flush();open(sys.argv[2],'wb').write(z.read(i))", zipFile, path.join(dir, "x.xml")]).toString().trim();
    expect(out).toBe("JPK_V7M_2026_01.xml 8");
    expect(fs.readFileSync(path.join(dir, "x.xml"), "utf8")).toBe(xml);
  });

  it("metadane: rozmiar, SHA-256 dokumentu i MD5 części się zgadzają", () => {
    expect(tag("ContentLength")).toBe(String(Buffer.byteLength(xml)));
    expect(p.initUpload).toContain(`<HashValue algorithm="SHA-256" encoding="Base64">${createHash("sha256").update(xml).digest("base64")}</HashValue>`);
    expect(p.initUpload).toContain(`<HashValue algorithm="MD5" encoding="Base64">${createHash("md5").update(p.parts[0].data).digest("base64")}</HashValue>`);
    expect(p.initUpload).toContain('<FormCode systemCode="JPK_V7M (3)" schemaVersion="1-0E">JPK_VAT</FormCode>');
    expect(p.initUpload).toContain('filesNumber="1"');
    // klucz AES zaszyfrowany RSA 2048 (certyfikat MF) = 256 bajtów
    expect(Buffer.from(tag("EncryptionKey")!, "base64")).toHaveLength(256);
  });

  it("dane autoryzujące: zaszyfrowane tym samym kluczem i zgodne ze schematem SIG-2008 v2", () => {
    const plain = decrypt(Buffer.from(tag("AuthData")!, "base64")).toString("utf8");
    expect(plain).toBe(authDataXml(auth));
    expect(plain).toContain("<podp:NIP>5260250274</podp:NIP>");
    expect(plain).toContain("<podp:Kwota>85432.10</podp:Kwota>");
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sig-")), "a.xml");
    fs.writeFileSync(f, plain);
    execFileSync("xmllint", ["--noout", "--schema", "server/schemas/jpk/SIG-2008_v2-0.xsd", f], { stdio: "pipe" });
  });

  it("statusy bramki (419 = błędne dane autoryzujące — tak odpowiedziała bramka testowa na fikcyjne dane)", () => {
    expect(statusKind(419)).toBe("odrzucony");
    expect([100, 120, 200, 401, 300].map(statusKind)).toEqual(["w_toku", "w_toku", "przyjety", "odrzucony", "odrzucony"]);
  });
});

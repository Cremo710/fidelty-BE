/**
 * visionOcrService — Fase 1
 * Estrae i campi rilevanti da una foto di scontrino usando Google Cloud Vision.
 *
 * I parser dei singoli campi falliscono indipendentemente: un campo mancante
 * è { value: null, confidence: 0 }. Errori di servizio e timeout invece propagano
 * al controller, che impedisce la persistenza e restituisce un errore applicativo.
 */

import ImageAnnotatorClient from "@google-cloud/vision";
import sharp from "sharp";
import { MAX_IMAGE_PIXELS } from "../utils/imageUpload.js";

// ─── Tipi pubblici ─────────────────────────────────────────────────────────

export interface OcrField<T> {
  value: T | null;
  confidence: number;  // 0–1: 1 se letto, 0 se non trovato
  raw: string | null;  // testo grezzo da cui è stato estratto il valore
}

export interface AmountField {
  value: number | null;
  confidence: number;   // 0–1
  raw: string | null;   // token numerico grezzo
  label: string | null; // label su cui è stato agganciato
  line: string | null;  // riga completa, utile per il debug
}

export interface ParseAmountOptions {
  /** Importo massimo plausibile per uno scontrino bar. Default 2000 €. */
  maxAmount?: number;
  /** Righe da guardare in avanti se la label non ha numeri sulla propria riga. Default 2. */
  lookaheadLines?: number;
  /**
   * Se true e nessuna label viene trovata, cerca l'ultimo importo con decimali
   * nella parte finale dello scontrino. Confidenza bassa. Default true.
   */
  enableFallback?: boolean;
}

export interface OcrReceiptResult {
  amount:     AmountField;        // in euro
  vatNumber:  OcrField<string>;   // 11 cifre
  docId:      OcrField<string>;   // formato XXXX-XXXX oppure progressivo XXXX
  date:       OcrField<string>;   // ISO yyyy-mm-dd
  rawText:    string;
  durationMs: number;
}

// ─── Client Vision (lazy singleton) ────────────────────────────────────────

let _client: InstanceType<typeof ImageAnnotatorClient.ImageAnnotatorClient> | null = null;

function getVisionClient(): InstanceType<typeof ImageAnnotatorClient.ImageAnnotatorClient> {
  if (_client) return _client;

  const credJson = process.env.GOOGLE_CREDENTIALS;
  if (!credJson) {
    throw new Error("GOOGLE_CREDENTIALS non configurata");
  }

  let credentials: object;
  try {
    credentials = JSON.parse(credJson);
  } catch {
    try {
      credentials = JSON.parse(Buffer.from(credJson, "base64").toString("utf-8"));
    } catch {
      throw new Error("GOOGLE_CREDENTIALS: non è JSON valido né base64-encoded JSON");
    }
  }

  _client = new ImageAnnotatorClient.ImageAnnotatorClient({ credentials });
  return _client;
}

// ─── Pre-processing immagine ────────────────────────────────────────────────

async function preprocessImage(buffer: Buffer): Promise<Buffer> {
  return sharp(buffer, { limitInputPixels: MAX_IMAGE_PIXELS })
    .resize({ width: 1600, withoutEnlargement: true })
    .grayscale()
    .normalize()
    .jpeg({ quality: 85 })
    .toBuffer();
}

// ─── Parser: importo ────────────────────────────────────────────────────────
// Righe preservate, lookup dopo label, ranking per priorità e fallback finale.

const AMOUNT_LABELS: Array<{ name: string; re: RegExp; priority: number }> = [
  { name: "TOTALE COMPLESSIVO", re: /\bTOTALE\s+COMPLESSIVO\b/, priority: 100 },
  { name: "TOTALE DA PAGARE", re: /\bTOTALE\s+DA\s+PAGARE\b/, priority: 96 },
  { name: "TOTALE DOCUMENTO", re: /\bTOTALE\s+DOCUMENTO\b/, priority: 94 },
  { name: "IMPORTO PAGATO", re: /\bIMPORTO\s+PAGATO\b/, priority: 92 },
  { name: "TOTALE EURO", re: /\bTOTALE\s+EUROS?\b|\bTOTALE\s+€/, priority: 90 },
  { name: "TOTALE", re: /\bTOTALE\b/, priority: 60 },
];

const NOISE_LINE = new RegExp(
  [
    "\\bSUBTOTALE\\b",
    "\\bTOTALE\\s+PARZIALE\\b",
    "\\bTOTALE\\s+IVA\\b",
    "\\bDI\\s+CUI\\s+IVA\\b",
    "\\bIMPONIBILE\\b",
    "\\bALIQUOTA\\b",
    "\\bTOTALE\\s+SCONT",
    "\\bSCONTO\\b",
    "\\bTOTALE\\s+PUNTI\\b",
    "\\bPUNTI\\b",
    "\\bRESTO\\b",
    "\\bNON\\s+RISCOSSO\\b",
    "\\bTOTALE\\s+ARTICOLI\\b",
    "\\bN\\.?\\s*ARTICOLI\\b",
    "\\bPEZZI\\b",
    "\\bTOTALE\\s+RESI\\b",
    "\\bANNULL",
  ].join("|"),
);

const DATE_OR_TIME_LINE = /\b\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}\b|\b\d{1,2}:\d{2}\b/;
const NON_AMOUNT_CONTEXT_LINE = /\b(?:DOCUMENTO|RT\b|TEL\b|ORA\b|DATA\b|CASSA\b|OPERATORE\b|CODICE\b)\b/;

const NUMBER_TOKEN = /\d{1,3}(?:[.\s]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?/g;

export function parseItalianNumber(raw: string): number | null {
  const s = raw.replace(/\s/g, "");
  if (!/\d/.test(s)) return null;

  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  let sepIndex = -1;

  if (lastComma > -1 && lastDot > -1) {
    sepIndex = Math.max(lastComma, lastDot);
  } else if (lastComma > -1) {
    sepIndex = lastComma;
  } else if (lastDot > -1) {
    sepIndex = s.length - lastDot - 1 === 3 ? -1 : lastDot;
  }

  if (sepIndex === -1) {
    const n = Number(s.replace(/[.,]/g, ""));
    return Number.isFinite(n) ? n : null;
  }

  const intPart = s.slice(0, sepIndex).replace(/[.,]/g, "");
  const decPart = s.slice(sepIndex + 1);
  const n = Number(`${intPart || "0"}.${decPart}`);
  return Number.isFinite(n) ? n : null;
}

interface Candidate {
  value: number;
  raw: string;
  hasDecimals: boolean;
}

function findCandidates(segment: string, maxAmount: number): Candidate[] {
  const out: Candidate[] = [];
  const re = new RegExp(NUMBER_TOKEN.source, "g");
  let match: RegExpExecArray | null;

  while ((match = re.exec(segment)) !== null) {
    const raw = match[0];
    const value = parseItalianNumber(raw);
    if (value === null || value <= 0 || value > maxAmount) continue;
    out.push({ raw, value, hasDecimals: /[.,]\d{1,2}$/.test(raw.replace(/\s/g, "")) });
  }

  return out;
}

function pickCandidate(candidates: Candidate[]): Candidate | null {
  if (candidates.length === 0) return null;
  const withDecimals = candidates.filter((candidate) => candidate.hasDecimals);
  const pool = withDecimals.length > 0 ? withDecimals : candidates;
  return pool[pool.length - 1];
}

function normalizeReceiptLines(text: string): string[] {
  return toLines(text);
}

function toLines(text: string): string[] {
  return text
    .toUpperCase()
    .replace(/\u00A0/g, " ")
    .replace(/[^\S\r\n]+/g, " ")
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function parseAmount(text: string, options: ParseAmountOptions = {}): AmountField {
  const maxAmount = options.maxAmount ?? 2000;
  const lookahead = options.lookaheadLines ?? 2;
  const enableFallback = options.enableFallback ?? true;

  if (!text || typeof text !== "string") {
    return { value: null, confidence: 0, raw: null, label: null, line: null };
  }

  const lines = toLines(text);
  if (lines.length === 0) {
    return { value: null, confidence: 0, raw: null, label: null, line: null };
  }

  let best: (AmountField & { score: number }) | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (NOISE_LINE.test(line)) continue;

    for (const label of AMOUNT_LABELS) {
      const match = line.match(label.re);
      if (!match || match.index === undefined) continue;

      const after = line.slice(match.index + match[0].length);
      let candidate = pickCandidate(findCandidates(after, maxAmount));
      let fromNextLine = false;
      let sourceLine = line;

      if (!candidate) {
        for (let look = index + 1; look <= index + lookahead && look < lines.length; look += 1) {
          const lookLine = lines[look];
          if (NOISE_LINE.test(lookLine)) continue;
          if (DATE_OR_TIME_LINE.test(lookLine)) continue;
          if (NON_AMOUNT_CONTEXT_LINE.test(lookLine)) continue;

          const next = pickCandidate(
            findCandidates(lookLine, maxAmount).filter(
              (nextCandidate) => nextCandidate.hasDecimals || /\bEURO\b|€|\bCREDITO\b|\bDEBITO\b/.test(lookLine),
            ),
          );

          if (next) {
            candidate = next;
            fromNextLine = true;
            sourceLine = lookLine;
            break;
          }
        }
      }

      if (!candidate) continue;

      const score =
        label.priority +
        (candidate.hasDecimals ? 10 : 0) -
        (fromNextLine ? 20 : 0) +
        index / lines.length;

      let confidence: number;
      if (label.priority >= 90) confidence = candidate.hasDecimals ? 0.95 : 0.55;
      else confidence = candidate.hasDecimals ? 0.8 : 0.45;
      if (fromNextLine) confidence -= 0.2;

      if (!best || score > best.score) {
        best = {
          value: candidate.value,
          confidence: Math.max(0, Math.round(confidence * 100) / 100),
          raw: candidate.raw,
          label: label.name,
          line: sourceLine,
          score,
        };
      }

      break;
    }
  }

  if (best) {
    const { score: _score, ...field } = best;
    return field;
  }

  if (enableFallback) {
    const tail = lines.slice(Math.floor(lines.length * 0.6));
    const pool: Array<{ c: Candidate; line: string }> = [];

    for (const line of tail) {
      if (NOISE_LINE.test(line)) continue;
      for (const candidate of findCandidates(line, maxAmount)) {
        if (candidate.hasDecimals) pool.push({ c: candidate, line });
      }
    }

    if (pool.length > 0) {
      const top = pool.reduce((current, next) => (next.c.value > current.c.value ? next : current));
      return {
        value: top.c.value,
        confidence: 0.3,
        raw: top.c.raw,
        label: null,
        line: top.line,
      };
    }
  }

  return { value: null, confidence: 0, raw: null, label: null, line: null };
}

// ─── Parser: P.IVA ──────────────────────────────────────────────────────────
// Cerca prima il pattern esplicito, poi sequenza di 11 cifre nell'intestazione.

const PIVA_EXPLICIT_RE = /P\.?\s*IVA\s*:?\s*(\d{11})/i;
const PIVA_FALLBACK_RE = /\b(\d{11})\b/g;

function parseVatNumber(text: string): OcrField<string> {
  const normalized = text.toUpperCase();

  // 1. Match esplicito
  const explicit = normalized.match(PIVA_EXPLICIT_RE);
  if (explicit) return { value: explicit[1], confidence: 1, raw: explicit[0] };

  // 2. Fallback: prima sequenza di 11 cifre nel primo terzo del testo
  const firstThird = normalized.slice(0, Math.floor(normalized.length / 3));
  let match: RegExpExecArray | null;
  while ((match = PIVA_FALLBACK_RE.exec(firstThird)) !== null) {
    const candidate = match[1];
    // Scarta numeri che sembrano date o codici diversi (lunghezza esatta 11)
    if (candidate.length === 11) {
      return { value: candidate, confidence: 0.7, raw: candidate };
    }
  }

  return { value: null, confidence: 0, raw: null };
}

// All supported labels are kept here so new receipt formats can be added centrally.
export const DOC_ID_PATTERNS = [
  { rule: "numbered_document", label: /\bNUM(?:ERO)?\.?\s*DOC(?:UMENTO)?\.?\b/i, priority: 120, allowSingle: true },
  { rule: "document_label", label: /\bD[O0]C(?:UMENT[O0])?\b/i, priority: 110, allowSingle: true },
  { rule: "receipt_label", label: /\bSCONTRINO(?:\s+FISCALE)?\b/i, priority: 105, allowSingle: true },
  { rule: "generic_number_label", label: /\b(?:N(?:UM(?:ERO)?)?\.?|NR\.?|N[°º])\s*/i, priority: 65, allowSingle: true },
] as const;

const DOC_ID_BLOCK_RE = /([0-9OILSB]{4})\s*(?:([-\/.])|(\s+))\s*([0-9OILSB]{4})/gi;
const DOC_ID_SINGLE_RE = /\b([0-9OILSB]{4})\b/gi;
const DOC_ID_EXCLUDED_LINE_RE = /\b(?:P\.?\s*IVA|RT\b|M\.?\s*\d|OP\.?\s*\d|CAP\b|TEL(?:EFONO)?|TELEFONO|PREZZO|IMPORTO|TOTALE|IVA\b)\b|\b\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}\b|\b\d{1,2}:\d{2}\b/i;
const OCR_DIGIT_MAP: Record<string, string> = { O: "0", I: "1", L: "1", S: "5", B: "8" };

export interface DocIdCandidate {
  value: string;
  raw: string;
  rule: string;
  score: number;
}

function normalizeDocIdPart(part: string): string {
  return part.toUpperCase().replace(/[OILSB]/g, (char) => OCR_DIGIT_MAP[char] ?? char);
}

function isExcludedDocIdLine(line: string): boolean {
  return DOC_ID_EXCLUDED_LINE_RE.test(line);
}

export function extractDocId(text: string): DocIdCandidate | null {
  if (!text || typeof text !== "string") return null;
  const lines = normalizeReceiptLines(text);
  const candidates: Array<DocIdCandidate & { index: number }> = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    for (const pattern of DOC_ID_PATTERNS) {
      const labelMatch = pattern.label.exec(line);
      if (!labelMatch) continue;

      const labelEnd = (labelMatch.index ?? 0) + labelMatch[0].length;
      const fragments = [
        { text: line.slice(labelEnd), distance: 0, sourceLine: line },
        { text: lines[index + 1] ?? "", distance: 1, sourceLine: lines[index + 1] ?? "" },
      ];

      for (const fragment of fragments) {
        if (!fragment.text.trim() || isExcludedDocIdLine(fragment.sourceLine)) continue;
        const blockRe = new RegExp(DOC_ID_BLOCK_RE.source, "gi");
        let blockMatch: RegExpExecArray | null;
        while ((blockMatch = blockRe.exec(fragment.text)) !== null) {
          const first = normalizeDocIdPart(blockMatch[1]);
          const second = normalizeDocIdPart(blockMatch[4]);
          if (!/^\d{4}$/.test(first) || !/^\d{4}$/.test(second)) continue;
          const correctedCount = (blockMatch[1] + blockMatch[4]).replace(/[0-9]/g, "").length;
          candidates.push({
            value: `${first}-${second}`,
            raw: blockMatch[0],
            rule: pattern.rule,
            score: pattern.priority + 12 - fragment.distance * 8 + Math.min(index / lines.length, 1) * 5 - correctedCount,
            index,
          });
        }

        if (pattern.allowSingle) {
          const singleRe = new RegExp(DOC_ID_SINGLE_RE.source, "gi");
          let singleMatch: RegExpExecArray | null;
          while ((singleMatch = singleRe.exec(fragment.text)) !== null) {
            const value = normalizeDocIdPart(singleMatch[1]);
            if (!/^\d{4}$/.test(value)) continue;
            const correctedCount = singleMatch[1].replace(/[0-9]/g, "").length;
            candidates.push({
              value,
              raw: singleMatch[1],
              rule: pattern.rule,
              score: pattern.priority - 12 - fragment.distance * 8 + Math.min(index / lines.length, 1) * 5 - correctedCount,
              index,
            });
          }
        }
      }
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((left, right) => right.score - left.score);
  const best = candidates[0];
  const competing = candidates.find((candidate) => candidate.value !== best.value && best.score - candidate.score <= 8);
  if (competing) return null;
  const { index: _index, ...result } = best;
  return result;
}

function parseDocId(text: string): OcrField<string> {
  const candidate = extractDocId(text);
  if (!candidate) return { value: null, confidence: 0, raw: null };
  return {
    value: candidate.value,
    confidence: Math.min(1, Math.max(0, candidate.score / 85)),
    raw: candidate.raw,
  };
}

// ─── Parser: data ───────────────────────────────────────────────────────────
// Formati: dd-mm-yyyy, dd/mm/yyyy, dd.mm.yy

const DATE_RE = /\b(\d{2})[\/\-\.](\d{2})[\/\-\.](\d{2,4})\b/;

function parseDate(text: string): OcrField<string> {
  const match = text.match(DATE_RE);
  if (!match) return { value: null, confidence: 0, raw: null };
  const day = match[1];
  const month = match[2];
  const rawYear = match[3];
  const year = rawYear.length === 2 ? `20${rawYear}` : rawYear;
  const iso = `${year}-${month}-${day}`;
  // Sanity check
  const d = new Date(`${iso}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) {
    return { value: null, confidence: 0, raw: match[0] };
  }
  return { value: iso, confidence: 1, raw: match[0] };
}

// ─── Entry point principale ─────────────────────────────────────────────────

export async function extractReceiptFields(image: Buffer): Promise<OcrReceiptResult> {
  const startMs = Date.now();

  // Nessun testo OCR viene validato e salvato dal controller.
  const nullResult: OcrReceiptResult = {
    amount:    { value: null, confidence: 0, raw: null, label: null, line: null },
    vatNumber: { value: null, confidence: 0, raw: null },
    docId:     { value: null, confidence: 0, raw: null },
    date:      { value: null, confidence: 0, raw: null },
    rawText:   "",
    durationMs: 0,
  };

  try {
    const client = getVisionClient();

    // Pre-processing
    const processed = await preprocessImage(image);

    // Chiamata Vision con timeout (race: il client non accetta un AbortSignal)
    const VISION_TIMEOUT_MS = 15_000;
    let timeoutId: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error("OCR_TIMEOUT")), VISION_TIMEOUT_MS);
    });

    let rawText = "";
    try {
      const [result] = await Promise.race([
        client.documentTextDetection({ image: { content: processed.toString("base64") } }),
        timeoutPromise,
      ]);
      rawText = result.fullTextAnnotation?.text ?? "";
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }

    if (!rawText) return { ...nullResult, durationMs: Date.now() - startMs };

    // Parsing indipendente per ogni campo
    const amount    = tryParse(() => parseAmount(rawText, { lookaheadLines: 6 }));
    const vatNumber = tryParse(() => parseVatNumber(rawText));
    const docId     = tryParse(() => parseDocId(rawText));
    const date      = tryParse(() => parseDate(rawText));

    return {
      amount,
      vatNumber,
      docId,
      date,
      rawText,
      durationMs: Date.now() - startMs,
    };
  } catch (err) {
    const code = err instanceof Error && err.message === "OCR_TIMEOUT" ? "OCR_TIMEOUT" : "OCR_PROCESSING_FAILED";
    console.error("[receipt_ocr_failed]", { code });
    throw Object.assign(new Error(code), { code });
  }
}

/** Esegue il parser in modo silenzioso: se fallisce, ritorna campo null. */
function tryParse<T>(parser: () => T): T {
  try {
    return parser();
  } catch {
    return { value: null, confidence: 0, raw: null } as T;
  }
}

import { CliError } from "./errors.js";
import { assemblePagedMarkdown, cleanExtractedMarkdown, splitAndCleanPages } from "./markdown-slice.js";

const MAX_PAGES = 200;
const MAX_MARKDOWN_BYTES = 4 * 1_024 * 1_024;
const utf8Encoder = new TextEncoder();

interface ParsedPdfDocument {
  readonly numPages: number;
  cleanup?: (keepLoadedFonts?: boolean) => void | Promise<void>;
  destroy?: () => void | Promise<void>;
}

type Pdf2Md = (
  bytes: Uint8Array,
  callbacks: { readonly documentParsed: (document: ParsedPdfDocument) => void },
) => Promise<string>;

let cachedConverter: Pdf2Md | undefined;

const PDF2MD_OPEN_FENCE_RE = /^(?:[ ]{0,3}|[ ]{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]{1,4})(`{3,}|~{3,})([\s\S]*)$/u;
const PDF2MD_CLOSE_FENCE_RE = /^[ ]{0,7}(`{3,}|~{3,})[ \t]*$/u;
const PDF2MD_PROMOTED_CLOSE_FENCE_RE = /^#{1,6}[ \t]+(`{3,}|~{3,})[ \t]*$/u;

/**
 * Un-mangles `@opendocsg/pdf2md`'s `FindTitles` heuristic, which promotes standalone closing fences
 * (lines without lowercase letters such as `~~~` or ```` ``` ````) to synthetic ATX headings
 * (`## ~~~ `) inside an open fenced code block, and trims trailing spaces/blank lines appended by `pdf2md`.
 * Isolated strictly to `defaultConverter()` so raw Markdown inputs passed to `cleanExtractedMarkdown` are never altered.
 */
function normalizePdf2MdOutput(raw: string): string {
  const trimmed = raw.replace(/\r\n?/gu, "\n").trim();
  if (!trimmed) return "";
  const lines = trimmed.split("\n");
  let activeFence: { readonly char: string; readonly length: number } | undefined;
  const out: string[] = [];

  for (const line of lines) {
    if (line === "<!-- PAGE_BREAK -->") {
      out.push(line);
      continue;
    }
    if (!activeFence) {
      const open = PDF2MD_OPEN_FENCE_RE.exec(line);
      if (open) {
        const marker = open[1]!;
        const char = marker[0]!;
        const info = open[2]!;
        if (!(char === "`" && info.includes("`"))) {
          activeFence = { char, length: marker.length };
        }
      }
      out.push(line);
      continue;
    }

    const close = PDF2MD_CLOSE_FENCE_RE.exec(line);
    if (close && close[1]![0] === activeFence.char && close[1]!.length >= activeFence.length) {
      activeFence = undefined;
      out.push(line);
      continue;
    }

    const promotedClose = PDF2MD_PROMOTED_CLOSE_FENCE_RE.exec(line);
    if (promotedClose && promotedClose[1]![0] === activeFence.char && promotedClose[1]!.length >= activeFence.length) {
      activeFence = undefined;
      out.push(promotedClose[1]!);
      continue;
    }

    out.push(line);
  }

  return out.join("\n");
}

async function defaultConverter(): Promise<Pdf2Md> {
  if (!cachedConverter) {
    const mod = await import("@opendocsg/pdf2md");
    const rawConvert = (mod.default ?? mod) as unknown as Pdf2Md;
    cachedConverter = async (bytes, callbacks) => normalizePdf2MdOutput(await rawConvert(bytes, callbacks));
  }
  return cachedConverter;
}

export interface PdfMarkdown {
  readonly pages: number;
  readonly markdown: string;
}

export interface PdfMarkdownDocument extends PdfMarkdown {
  readonly pageTexts: readonly string[];
  readonly pageRanges: readonly (readonly [number, number])[];
}

function pageCountError(): CliError {
  return new CliError("upstream_contract", `Task sheet page count must be between 1 and ${MAX_PAGES}`);
}

async function releasePdf(document: ParsedPdfDocument): Promise<void> {
  try {
    await document.cleanup?.(false);
  } catch {}
  try {
    await document.destroy?.();
  } catch {}
}

export async function pdfToMarkdownDocument(
  bytes: Uint8Array,
  title: string,
  converter?: Pdf2Md,
): Promise<PdfMarkdownDocument> {
  const convert = converter ?? await defaultConverter();
  let pages = 0;
  let body: string;
  let parsedDocument: ParsedPdfDocument | undefined;
  try {
    body = await convert(bytes, {
      documentParsed: (document) => {
        parsedDocument = document;
        pages = document.numPages;
        if (pages <= 0 || pages > MAX_PAGES) throw pageCountError();
      },
    });
  } catch (error) {
    if (parsedDocument) await releasePdf(parsedDocument);
    if (error instanceof CliError) throw error;
    throw new CliError("upstream_contract", "OnTrack returned a task sheet that could not be converted to Markdown");
  }
  if (pages <= 0 || pages > MAX_PAGES) throw pageCountError();
  const split = splitAndCleanPages(body, { expectedPages: pages });
  if (!split.markdown) throw new CliError("upstream_contract", "Task sheet contains no extractable text");
  const heading = cleanExtractedMarkdown(title).replace(/\s+/gu, " ");
  const { markdown, pageRanges } = assemblePagedMarkdown(`# ${heading}\n\n`, split.pageTexts);
  if (utf8Encoder.encode(markdown).length > MAX_MARKDOWN_BYTES) {
    throw new CliError("upstream_contract", "Task sheet Markdown exceeds the 4 MiB output limit");
  }
  return { pages, markdown, pageTexts: split.pageTexts, pageRanges };
}

export async function pdfToMarkdown(bytes: Uint8Array, title: string, converter?: Pdf2Md): Promise<PdfMarkdown> {
  const doc = await pdfToMarkdownDocument(bytes, title, converter);
  return { pages: doc.pages, markdown: doc.markdown };
}

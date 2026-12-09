import { CliError } from "./errors.js";

// Runtime-neutral Markdown cleaning, outline extraction, section matching, and
// page-range slicing shared between the local CLI (`src/pdf.ts`, `src/application.ts`)
// and the remote Cloudflare Worker (`src/worker/tools.ts`).

export interface TaskReadSliceOptions {
  readonly outline?: boolean | undefined;
  readonly section?: string | undefined;
  readonly pages?: string | undefined;
}

export interface MarkdownPageDocument {
  readonly pages: number;
  readonly markdown: string;
  readonly pageTexts: readonly string[];
  readonly hasPageBoundaries: boolean;
}

export interface MarkdownSectionHeading {
  readonly level: number;
  readonly title: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly chars: number;
}

const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]/gu;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF\u00AD]/gu;
const PAGE_BREAK_LINE_RE = /^[ \t]*<!--\s*PAGE_BREAK\s*-->[ \t]*$/iu;
const FORM_FEED_SPLIT_RE = /\r?\n?\f\r?\n?/gu;
const INLINE_MD_DATA_IMAGE_RE = /!\[[^\]]*\]\(\s*data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+\s*\)/giu;
const INLINE_HTML_DATA_IMAGE_RE = /<img\b[^>]*\bsrc=["']data:image\/[a-z0-9.+-]+;base64,[^"']+["'][^>]*>/giu;
const BARE_DATA_IMAGE_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{32,}/giu;
const LIST_MARKER_PREFIX_RE = /^(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)/u;
const THEMATIC_BREAK_RE = /^[ ]{0,3}(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$/u;
const JUNK_HEADING_RE = /^[ ]{0,3}#{1,6}(?:[ \t]+[^\p{L}\p{N}]*)?$/u;
const ATX_HEADING_RE = /^[ ]{0,3}(#{1,6})[ \t]+([\s\S]+?)(?:[ \t]+#+)?[ \t]*$/u;

interface FenceState {
  readonly char: string;
  readonly length: number;
  /** Content indent column of the enclosing container (0 at top-level, >0 inside list items). */
  readonly containerIndent: number;
  /** Opening fence line (e.g. "    ~~~python" or "~~~python") for re-opening cross-page slices. */
  readonly openingLine: string;
}

interface ParsedListChain {
  readonly contentIndents: readonly number[];
  /** True when >=5 columns of spaces/tabs follow the final marker before non-blank text (CommonMark §5.2). */
  readonly startsIndentedCode: boolean;
  /** Present when a fenced code block starts directly on a list-marker line (e.g. `- ~~~python`). */
  readonly startsFence: FenceState | undefined;
  /** True when the line leaves no open paragraph (empty list item, ATX heading, or thematic break). */
  readonly allowsIndentedCodeAfter: boolean;
}

function isBlankLine(line: string): boolean {
  return /^[ \t]*$/u.test(line);
}

/** Strips leading and (optionally) trailing blank lines without modifying horizontal whitespace on non-blank lines. */
function trimEdgeBlankLines(lines: readonly string[], trimTrailing: boolean): string {
  let start = 0;
  while (start < lines.length && isBlankLine(lines[start]!)) {
    start += 1;
  }
  let end = lines.length;
  if (trimTrailing) {
    while (end > start && isBlankLine(lines[end - 1]!)) {
      end -= 1;
    }
  }
  return lines.slice(start, end).join("\n");
}

interface BlockScanState {
  activeFence: FenceState | undefined;
  indentedCodeMinIndent: number | null;
  listIndentStack: number[];
  prevWasBlank: boolean;
  /** CommonMark §4.4: true unless the immediately preceding line continued an open paragraph. */
  canStartIndentedCode: boolean;
}

function createBlockScanState(initialFence?: FenceState): BlockScanState {
  return {
    activeFence: initialFence,
    indentedCodeMinIndent: null,
    listIndentStack: initialFence && initialFence.containerIndent > 0 ? [initialFence.containerIndent] : [],
    prevWasBlank: true,
    canStartIndentedCode: true,
  };
}

/** Computes leading indentation column width, expanding tabs to 4-column stops (CommonMark §2.2). */
function leadingIndentColumns(line: string): number {
  let col = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === " ") {
      col += 1;
    } else if (ch === "\t") {
      col += 4 - (col % 4);
    } else {
      break;
    }
  }
  return col;
}

/** Strips up to `cols` leading visual columns (spaces/tabs with 4-col tab stops) from a line. */
function dedentColumns(line: string, cols: number): string {
  if (cols <= 0) return line;
  let col = 0;
  let index = 0;
  while (index < line.length && col < cols) {
    const ch = line[index]!;
    if (ch === " ") {
      col += 1;
      index += 1;
    } else if (ch === "\t") {
      const nextCol = col + (4 - (col % 4));
      index += 1;
      if (nextCol > cols) {
        return " ".repeat(nextCol - cols) + line.slice(index);
      }
      col = nextCol;
    } else {
      break;
    }
  }
  return line.slice(index);
}

/**
 * Parses one or more chained CommonMark list item markers on a single line (e.g. `- foo`, `1. ~~~js`,
 * `- - ~~~python`) starting at column <= baseIndent + 3, returning their content indent columns and
 * whether the first line immediately starts an indented or fenced code block (CommonMark §5.2).
 */
function parseListChain(line: string, baseIndent: number): ParsedListChain | null {
  const contentIndents: number[] = [];
  let col = 0;
  let index = 0;
  let currentBase = baseIndent;

  while (index < line.length) {
    while (index < line.length) {
      const ch = line[index]!;
      if (ch === " ") {
        col += 1;
        index += 1;
      } else if (ch === "\t") {
        col += 4 - (col % 4);
        index += 1;
      } else {
        break;
      }
    }
    if (col > currentBase + 3) break;
    const rest = line.slice(index);
    // CommonMark §4.1: thematic breaks (`- - -`, `* * *`) take precedence over list items.
    if (THEMATIC_BREAK_RE.test(rest)) break;
    const markerMatch = LIST_MARKER_PREFIX_RE.exec(rest);
    if (!markerMatch) break;
    const markerLen = markerMatch[0].length;
    const afterMarkerCol = col + markerLen;
    let contentCol = afterMarkerCol;
    let cursor = index + markerLen;
    while (cursor < line.length) {
      const ch = line[cursor]!;
      if (ch === " ") {
        contentCol += 1;
        cursor += 1;
      } else if (ch === "\t") {
        contentCol += 4 - (contentCol % 4);
        cursor += 1;
      } else {
        break;
      }
    }
    const spacesAfterMarker = contentCol - afterMarkerCol;
    if (cursor >= line.length) {
      contentIndents.push(afterMarkerCol + 1);
      return { contentIndents, startsIndentedCode: false, startsFence: undefined, allowsIndentedCodeAfter: true };
    }
    // CommonMark §5.2: >=5 columns of space/tab after marker begins an indented code block on line 1.
    if (spacesAfterMarker >= 5) {
      contentIndents.push(afterMarkerCol + 1);
      return { contentIndents, startsIndentedCode: true, startsFence: undefined, allowsIndentedCodeAfter: true };
    }
    const contentIndent = afterMarkerCol + Math.max(1, spacesAfterMarker);
    contentIndents.push(contentIndent);
    const contentText = line.slice(cursor);
    const fence = advanceFenceState(contentText, undefined, 0);
    if (fence.isFenceLine && fence.nextFence) {
      return {
        contentIndents,
        startsIndentedCode: false,
        startsFence: { ...fence.nextFence, containerIndent: contentIndent },
        allowsIndentedCodeAfter: false,
      };
    }
    col = contentCol;
    index = cursor;
    currentBase = contentIndent;
  }

  if (contentIndents.length === 0) return null;
  const trailingContent = line.slice(index);
  const allowsIndentedCodeAfter = trailingContent.length === 0
    || ATX_HEADING_RE.test(trailingContent)
    || THEMATIC_BREAK_RE.test(trailingContent);
  return { contentIndents, startsIndentedCode: false, startsFence: undefined, allowsIndentedCodeAfter };
}

function advanceFenceState(
  line: string,
  activeFence: FenceState | undefined,
  containerIndent = 0,
): {
  readonly isFenceLine: boolean;
  readonly nextFence: FenceState | undefined;
} {
  const trimmedRight = line.replace(/[ \t]+$/u, "");
  const indent = leadingIndentColumns(trimmedRight);
  const minIndent = activeFence ? activeFence.containerIndent : containerIndent;
  const maxIndent = minIndent + 3;
  if (indent < minIndent || indent > maxIndent) return { isFenceLine: false, nextFence: activeFence };
  let markerStart = 0;
  while (markerStart < trimmedRight.length && (trimmedRight[markerStart] === " " || trimmedRight[markerStart] === "\t")) {
    markerStart += 1;
  }
  const rest = trimmedRight.slice(markerStart);
  const fenceMatch = /^(`{3,}|~{3,})/u.exec(rest);
  if (!fenceMatch) return { isFenceLine: false, nextFence: activeFence };
  const marker = fenceMatch[1]!;
  const char = marker[0]!;
  const afterMarker = rest.slice(marker.length);
  if (!activeFence) {
    // CommonMark §4.5: backtick fence info strings cannot contain backticks (e.g. ```inline```).
    if (char === "`" && afterMarker.includes("`")) {
      return { isFenceLine: false, nextFence: activeFence };
    }
    return {
      isFenceLine: true,
      nextFence: { char, length: marker.length, containerIndent, openingLine: trimmedRight },
    };
  }
  // CommonMark §4.5: closing fences may only have optional ASCII spaces/tabs after the fence chars (never \u2028/\u2029/\u00A0).
  if (
    activeFence.char === char
    && marker.length >= activeFence.length
    && /^[ \t]*$/u.test(afterMarker)
  ) {
    return { isFenceLine: true, nextFence: undefined };
  }
  return { isFenceLine: false, nextFence: activeFence };
}

type LineBlockKind = "fence" | "fenced_code" | "blank" | "indented_code" | "prose";

/** Advances CommonMark block state (fences, indented code blocks, and list container columns) by one line. */
function stepBlockLine(rawLine: string, state: BlockScanState): LineBlockKind {
  const blank = isBlankLine(rawLine);
  const lineIndent = leadingIndentColumns(rawLine);

  if (state.activeFence) {
    if (blank) {
      state.prevWasBlank = true;
      state.canStartIndentedCode = true;
      return "fenced_code";
    }
    // CommonMark §5.2: a non-blank line indented less than a list container's required content indent
    // terminates the list item and implicitly closes any unclosed fenced code block inside it.
    if (state.activeFence.containerIndent > 0 && lineIndent < state.activeFence.containerIndent) {
      state.activeFence = undefined;
      state.indentedCodeMinIndent = null;
      state.canStartIndentedCode = true;
      while (state.listIndentStack.length > 0 && state.listIndentStack[state.listIndentStack.length - 1]! > lineIndent) {
        state.listIndentStack.pop();
      }
    } else {
      const fence = advanceFenceState(rawLine, state.activeFence, state.activeFence.containerIndent);
      if (fence.isFenceLine) {
        state.activeFence = fence.nextFence;
        state.indentedCodeMinIndent = null;
        while (state.listIndentStack.length > 0 && state.listIndentStack[state.listIndentStack.length - 1]! > lineIndent) {
          state.listIndentStack.pop();
        }
        state.prevWasBlank = false;
        state.canStartIndentedCode = true;
        return "fence";
      }
      state.prevWasBlank = false;
      state.canStartIndentedCode = false;
      return "fenced_code";
    }
  }

  if (blank) {
    state.prevWasBlank = true;
    state.canStartIndentedCode = true;
    return "blank";
  }

  // Continue an active indented code block while lines remain at or past its minimum indent.
  if (state.indentedCodeMinIndent !== null && lineIndent >= state.indentedCodeMinIndent) {
    state.prevWasBlank = false;
    state.canStartIndentedCode = true;
    return "indented_code";
  }
  state.indentedCodeMinIndent = null;

  // After a blank line, exit any list levels whose required content indent exceeds this line's indent.
  if (state.prevWasBlank) {
    while (state.listIndentStack.length > 0 && state.listIndentStack[state.listIndentStack.length - 1]! > lineIndent) {
      state.listIndentStack.pop();
    }
  } else if (state.listIndentStack.length > 0) {
    // On a tight line less indented than the current list item, check if it interrupts the list
    // with an outer fence, ATX heading, or thematic break.
    const activeBase = state.listIndentStack[state.listIndentStack.length - 1]!;
    if (lineIndent < activeBase) {
      let outerDepth = state.listIndentStack.length;
      while (outerDepth > 0 && state.listIndentStack[outerDepth - 1]! > lineIndent) {
        outerDepth -= 1;
      }
      const outerBase = outerDepth > 0 ? state.listIndentStack[outerDepth - 1]! : 0;
      const outerFence = advanceFenceState(rawLine, undefined, outerBase);
      if (outerFence.isFenceLine) {
        state.listIndentStack.length = outerDepth;
        state.activeFence = outerFence.nextFence;
        state.prevWasBlank = false;
        state.canStartIndentedCode = false;
        return "fence";
      }
      const outerDedented = outerBase > 0 ? dedentColumns(rawLine, outerBase) : rawLine;
      if (ATX_HEADING_RE.test(outerDedented) || THEMATIC_BREAK_RE.test(outerDedented)) {
        state.listIndentStack.length = outerDepth;
      }
    }
  }

  const baseIndent = state.listIndentStack.length > 0 ? state.listIndentStack[state.listIndentStack.length - 1]! : 0;

  // Check for an opening fence indented up to 3 columns past the active container's content column.
  const openFence = advanceFenceState(rawLine, undefined, baseIndent);
  if (openFence.isFenceLine) {
    state.activeFence = openFence.nextFence;
    state.prevWasBlank = false;
    state.canStartIndentedCode = false;
    return "fence";
  }

  // CommonMark §4.4 & §5.2: after a blank line or any non-paragraph block (ATX heading, thematic break,
  // closing fence, indented code, empty list item), >=4 columns past the active container's content indent is indented code.
  if (state.canStartIndentedCode && lineIndent >= baseIndent + 4) {
    state.indentedCodeMinIndent = baseIndent + 4;
    state.prevWasBlank = false;
    state.canStartIndentedCode = true;
    return "indented_code";
  }

  // Track CommonMark list item content indent columns (including nested, sibling, first-line code, and list-line fences).
  let parsedList: ParsedListChain | null = null;
  if (!state.prevWasBlank && state.listIndentStack.length > 0 && lineIndent < baseIndent) {
    let outerDepth = state.listIndentStack.length;
    while (outerDepth > 0 && state.listIndentStack[outerDepth - 1]! > lineIndent) {
      outerDepth -= 1;
    }
    const outerBase = outerDepth > 0 ? state.listIndentStack[outerDepth - 1]! : 0;
    parsedList = parseListChain(rawLine, outerBase);
    if (parsedList) {
      state.listIndentStack.length = outerDepth;
      state.listIndentStack.push(...parsedList.contentIndents);
    }
  } else {
    parsedList = parseListChain(rawLine, baseIndent);
    if (parsedList) {
      state.listIndentStack.push(...parsedList.contentIndents);
    }
  }

  if (parsedList?.startsFence) {
    state.activeFence = parsedList.startsFence;
    state.indentedCodeMinIndent = null;
    state.prevWasBlank = false;
    state.canStartIndentedCode = false;
    return "fence";
  }

  if (parsedList?.startsIndentedCode) {
    const innerIndent = parsedList.contentIndents[parsedList.contentIndents.length - 1]!;
    state.indentedCodeMinIndent = innerIndent + 4;
    state.prevWasBlank = false;
    state.canStartIndentedCode = true;
    return "indented_code";
  }

  if (parsedList) {
    state.prevWasBlank = false;
    state.canStartIndentedCode = parsedList.allowsIndentedCodeAfter;
    return "prose";
  }

  const dedented = baseIndent > 0 ? dedentColumns(rawLine, baseIndent) : rawLine;
  state.canStartIndentedCode = ATX_HEADING_RE.test(dedented) || THEMATIC_BREAK_RE.test(dedented);
  state.prevWasBlank = false;
  return "prose";
}

function computeBlockStateAfter(chunks: readonly string[], initial?: BlockScanState): BlockScanState {
  const state: BlockScanState = initial
    ? {
      activeFence: initial.activeFence,
      indentedCodeMinIndent: initial.indentedCodeMinIndent,
      listIndentStack: [...initial.listIndentStack],
      prevWasBlank: initial.prevWasBlank,
      canStartIndentedCode: initial.canStartIndentedCode,
    }
    : createBlockScanState();
  for (const chunk of chunks) {
    for (const line of chunk.split("\n")) {
      stepBlockLine(line, state);
    }
  }
  return state;
}

function cleanMarkdownChunk(
  raw: string,
  initialState?: BlockScanState,
  stripPageBreakLines = true,
): { readonly text: string; readonly state: BlockScanState } {
  const preCleaned = raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\r\n?/gu, "\n")
    .replace(CONTROL_CHAR_RE, "");

  const lines = preCleaned.split("\n");
  const out: string[] = [];
  const state: BlockScanState = initialState
    ? {
      activeFence: initialState.activeFence,
      indentedCodeMinIndent: initialState.indentedCodeMinIndent,
      listIndentStack: [...initialState.listIndentStack],
      prevWasBlank: initialState.prevWasBlank,
      canStartIndentedCode: initialState.canStartIndentedCode,
    }
    : createBlockScanState();
  let trailingBlankLines = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index]!;
    const prevWasBlankBefore = state.prevWasBlank;
    const canStartIndentedCodeBefore = state.canStartIndentedCode;
    const kind = stepBlockLine(rawLine, state);

    if (kind === "fence") {
      out.push(rawLine);
      trailingBlankLines = 0;
      continue;
    }

    if (kind === "fenced_code") {
      // Preserve fenced code blocks verbatim, including consecutive blank lines, NBSP, and spacing.
      out.push(rawLine);
      continue;
    }

    if (kind === "blank") {
      if (out.length === 0) continue;
      if (trailingBlankLines === 0) {
        out.push("");
        trailingBlankLines = 1;
      }
      continue;
    }

    if (kind === "indented_code") {
      out.push(rawLine);
      trailingBlankLines = 0;
      continue;
    }

    // Strip non-printing artifacts, standalone page-break comments, and inline base64 images on prose lines only;
    // never rewrite horizontal spaces or NBSP inside lines.
    if (stripPageBreakLines && PAGE_BREAK_LINE_RE.test(rawLine)) {
      state.prevWasBlank = prevWasBlankBefore;
      state.canStartIndentedCode = canStartIndentedCodeBefore;
      continue;
    }

    const cleanedProse = rawLine
      .replace(ZERO_WIDTH_RE, "")
      .replace(INLINE_MD_DATA_IMAGE_RE, "[inline image omitted]")
      .replace(INLINE_HTML_DATA_IMAGE_RE, "[inline image omitted]")
      .replace(BARE_DATA_IMAGE_RE, "[inline image omitted]");

    if (cleanedProse !== rawLine && isBlankLine(cleanedProse)) {
      state.prevWasBlank = prevWasBlankBefore;
      state.canStartIndentedCode = canStartIndentedCodeBefore;
      continue;
    }

    if (JUNK_HEADING_RE.test(cleanedProse)) {
      state.prevWasBlank = prevWasBlankBefore;
      state.canStartIndentedCode = canStartIndentedCodeBefore;
      continue;
    }

    out.push(cleanedProse);
    trailingBlankLines = 0;
  }

  while (!state.activeFence && out.length > 0 && out[out.length - 1] === "") {
    out.pop();
  }

  return {
    text: out.join("\n"),
    state,
  };
}

/**
 * Normalizes PDF-extracted Markdown without stripping meaningful content or altering code spans/fences.
 */
export function cleanExtractedMarkdown(raw: string): string {
  return cleanMarkdownChunk(raw).text;
}

export interface PagedMarkdownAssembly {
  readonly markdown: string;
  readonly pageRanges: readonly (readonly [number, number])[];
}

/** Joins cleaned per-page text after an optional heading prefix and records exact slice offsets per page. */
export function assemblePagedMarkdown(prefix: string, pageTexts: readonly string[]): PagedMarkdownAssembly {
  let cursor = prefix.length;
  const pageRanges: Array<readonly [number, number]> = [];
  const nonEmpty: string[] = [];
  for (const pageText of pageTexts) {
    if (pageText.length === 0) {
      pageRanges.push([cursor, cursor]);
      continue;
    }
    if (nonEmpty.length > 0) cursor += 2;
    const start = cursor;
    const end = start + pageText.length;
    pageRanges.push([start, end]);
    nonEmpty.push(pageText);
    cursor = end;
  }
  return {
    markdown: `${prefix}${nonEmpty.join("\n\n")}\n`,
    pageRanges,
  };
}

export interface SplitPagesOptions {
  readonly title?: string | undefined;
  /** Known PDF page count (when `1`, literal `<!-- PAGE_BREAK -->` comments never split into extra pages). */
  readonly expectedPages?: number | undefined;
}

function splitExactColumn0PageBreaks(lines: readonly string[]): string[] {
  const pages: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line === "<!-- PAGE_BREAK -->") {
      pages.push(current.join("\n"));
      current = [];
    } else {
      current.push(line);
    }
  }
  pages.push(current.join("\n"));
  return pages;
}

function splitPagesOutsideCodeBlocks(raw: string): { readonly rawPages: string[]; readonly hasPageBoundaries: boolean } {
  const lines = raw.replace(/\r\n?/gu, "\n").split("\n");
  const scanState = createBlockScanState();
  const rawPages: string[] = [];
  let currentLines: string[] = [];
  let hasPageBoundaries = false;

  for (const line of lines) {
    const prevWasBlankBefore = scanState.prevWasBlank;
    const canStartIndentedCodeBefore = scanState.canStartIndentedCode;
    const kind = stepBlockLine(line, scanState);
    // Only treat standalone `<!-- PAGE_BREAK -->` lines as page delimiters outside fenced/indented code blocks.
    if (kind === "prose" && PAGE_BREAK_LINE_RE.test(line)) {
      rawPages.push(currentLines.join("\n"));
      currentLines = [];
      hasPageBoundaries = true;
      scanState.prevWasBlank = prevWasBlankBefore;
      scanState.canStartIndentedCode = canStartIndentedCodeBefore;
      continue;
    }
    currentLines.push(line);
  }
  rawPages.push(currentLines.join("\n"));
  return { rawPages, hasPageBoundaries };
}

/**
 * Splits raw converter Markdown into cleaned per-page text while removing page-break noise
 * and carrying fenced-code state across physical PDF page boundaries.
 */
export function splitAndCleanPages(
  raw: string,
  titleOrOptions?: string | SplitPagesOptions,
): MarkdownPageDocument {
  const title = typeof titleOrOptions === "string" ? titleOrOptions : titleOrOptions?.title;
  const expectedPages = typeof titleOrOptions === "string" ? undefined : titleOrOptions?.expectedPages;
  const singlePagePdf = expectedPages === 1;

  let rawPages: string[];
  let hasPageBoundaries = false;
  if (singlePagePdf) {
    rawPages = [raw];
  } else if (raw.includes("\f")) {
    FORM_FEED_SPLIT_RE.lastIndex = 0;
    rawPages = raw.split(FORM_FEED_SPLIT_RE);
    hasPageBoundaries = true;
  } else if (expectedPages !== undefined && expectedPages > 1) {
    const normalizedLines = raw.replace(/\r\n?/gu, "\n").split("\n");
    let exactCol0Count = 0;
    for (const line of normalizedLines) {
      if (line === "<!-- PAGE_BREAK -->") exactCol0Count += 1;
    }
    if (exactCol0Count === expectedPages - 1) {
      // Exact match with the multi-page PDF converter's column-0 `<!-- PAGE_BREAK -->` delimiters
      // (preserves indented literal `<!-- PAGE_BREAK -->` lines and splits fences spanning physical pages).
      rawPages = splitExactColumn0PageBreaks(normalizedLines);
      hasPageBoundaries = true;
    } else {
      const split = splitPagesOutsideCodeBlocks(raw);
      rawPages = split.rawPages;
      hasPageBoundaries = split.hasPageBoundaries;
    }
  } else {
    const split = splitPagesOutsideCodeBlocks(raw);
    rawPages = split.rawPages;
    hasPageBoundaries = split.hasPageBoundaries;
  }

  const pageTexts: string[] = [];
  let scanState: BlockScanState | undefined;
  for (const page of rawPages) {
    const cleaned = cleanMarkdownChunk(page, scanState, !singlePagePdf);
    pageTexts.push(cleaned.text);
    scanState = cleaned.state;
  }
  const nonEmptyPages = pageTexts.filter((page) => page.length > 0);
  const body = nonEmptyPages.join("\n\n");
  if (!body) {
    return { pages: 0, markdown: "", pageTexts: [], hasPageBoundaries };
  }

  const markdown = title
    ? `# ${cleanExtractedMarkdown(title).replace(/\s+/gu, " ")}\n\n${body}\n`
    : body;

  return {
    pages: pageTexts.length,
    markdown,
    pageTexts,
    hasPageBoundaries,
  };
}

/** Parses ATX headings outside fenced code blocks with exact line ranges and character sizes. */
export function parseMarkdownHeadings(markdown: string, initialFence?: FenceState): MarkdownSectionHeading[] {
  const lines = markdown.split("\n");
  const rawHeadings: Array<{ readonly level: number; readonly title: string; readonly startLine: number }> = [];
  const state = createBlockScanState(initialFence);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const kind = stepBlockLine(line, state);
    if (kind !== "prose") continue;
    const match = ATX_HEADING_RE.exec(line);
    if (match) {
      const title = (match[2] ?? "").trim();
      if (title && !/^#+$/u.test(title)) {
        rawHeadings.push({
          level: (match[1] ?? "#").length,
          title,
          startLine: index,
        });
      }
    }
  }

  return rawHeadings.map((heading, index) => {
    let endLine = lines.length;
    for (let next = index + 1; next < rawHeadings.length; next += 1) {
      if (rawHeadings[next]!.level <= heading.level) {
        endLine = rawHeadings[next]!.startLine;
        break;
      }
    }
    const chars = trimEdgeBlankLines(lines.slice(heading.startLine, endLine), true).length;
    return { ...heading, endLine, chars };
  });
}

function formatSize(chars: number): string {
  if (chars >= 1_000) return `${(chars / 1_000).toFixed(1)} KB`;
  return `${chars} B`;
}

/** Builds a compact hierarchical outline of a task sheet for low-token navigation. */
export function formatMarkdownOutline(
  markdown: string,
  pageCount?: number,
  pageTexts?: readonly string[],
  options?: {
    readonly title?: string | undefined;
    readonly hasWrapperTitle?: boolean | undefined;
  },
): string {
  const headings = parseMarkdownHeadings(markdown);
  const totalChars = markdown.length;
  const approxTokens = Math.max(1, Math.ceil(totalChars / 4));
  const pagesLabel = pageCount && pageCount > 0 ? `${pageCount} ${pageCount === 1 ? "page" : "pages"}, ` : "";

  const first = headings[0];
  const skipWrapper = options?.hasWrapperTitle === true && first?.level === 1 && first.startLine === 0;
  const docTitle = skipWrapper ? first.title : (options?.title ?? "Task Sheet");
  const bodyHeadings = skipWrapper ? headings.slice(1) : headings;

  const lines: string[] = [
    `# ${docTitle} — Outline (${pagesLabel}${formatSize(totalChars)}, ~${approxTokens} tokens)`,
    "",
  ];

  if (bodyHeadings.length > 0) {
    const minLevel = Math.min(...bodyHeadings.map((heading) => heading.level));
    for (const heading of bodyHeadings) {
      const indent = "  ".repeat(Math.max(0, heading.level - minLevel));
      lines.push(`${indent}- ${heading.title} (${formatSize(heading.chars)})`);
    }
  } else if (pageTexts && pageTexts.length > 1) {
    lines.push("No subsection headings detected. Page previews:");
    lines.push("");
    for (let index = 0; index < pageTexts.length; index += 1) {
      const text = pageTexts[index] ?? "";
      const preview = text.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "(empty)";
      const clipped = preview.length > 90 ? `${preview.slice(0, 87)}...` : preview;
      lines.push(`- Page ${index + 1} (${formatSize(text.length)}): ${clipped}`);
    }
  } else {
    lines.push("No subsection headings detected.");
  }

  return `${lines.join("\n")}\n`;
}

function stripLeadingNumber(title: string): string {
  return title.replace(/^(?:\d+(?:\.\d+)*|[A-Za-z])[.):-]\s+/u, "").trim();
}

/** Extracts one or more sections whose headings match `query` (exact first, then substring). */
export function extractMarkdownSection(
  markdown: string,
  query: string,
  options?: {
    readonly hasWrapperTitle?: boolean | undefined;
    readonly initialFence?: FenceState | undefined;
  },
): string {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    throw new CliError("usage", "section query must not be empty");
  }

  const allHeadings = parseMarkdownHeadings(markdown, options?.initialFence);
  const first = allHeadings[0];
  const skipWrapper = options?.hasWrapperTitle === true && first?.level === 1 && first.startLine === 0 && allHeadings.length > 1;
  const candidates = skipWrapper ? allHeadings.slice(1) : allHeadings;

  const exact = candidates.filter((heading) => {
    const lower = heading.title.toLowerCase();
    return lower === normalized || stripLeadingNumber(lower) === normalized;
  });
  const matches = exact.length > 0
    ? exact
    : candidates.filter((heading) => heading.title.toLowerCase().includes(normalized));

  if (matches.length === 0) {
    const available = candidates.map((heading) => heading.title).slice(0, 15);
    const list = available.length > 0 ? ` Available sections: ${available.join(", ")}.` : " Document has no section headings.";
    throw new CliError("not_found", `No section matching ${JSON.stringify(query.trim())} found.${list}`);
  }

  // Drop matched child sections already contained inside an earlier matched ancestor section.
  const deduplicated: MarkdownSectionHeading[] = [];
  for (const heading of matches) {
    const covered = deduplicated.some(
      (parent) => parent.startLine <= heading.startLine && parent.endLine >= heading.endLine,
    );
    if (!covered) deduplicated.push(heading);
  }

  const lines = markdown.split("\n");
  const sections = deduplicated.map((heading) => {
    const sectionLines = lines.slice(heading.startLine, heading.endLine);
    const endFence = computeBlockStateAfter([sectionLines.join("\n")]).activeFence;
    // Trim only leading/trailing blank lines (never horizontal spaces on non-blank lines);
    // keep trailing blank lines when the section ends inside an open fenced code block.
    return trimEdgeBlankLines(sectionLines, !endFence);
  });
  return `${sections.join("\n\n")}\n`;
}

/** Parses a 1-based page specification like "2", "2-4", "3-", or "-3". */
export function parsePageRange(spec: string, totalPages: number): { readonly start: number; readonly end: number } {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new CliError("usage", 'Invalid page range "". Use a page number (e.g. 2) or range (e.g. 2-4).');
  }
  const match = /^(\d*)\s*(?:-\s*(\d*))?$/u.exec(trimmed);
  if (!match || (!match[1] && !match[2])) {
    throw new CliError("usage", `Invalid page range ${JSON.stringify(trimmed)}. Use a page number (e.g. 2) or range (e.g. 2-4).`);
  }
  const hasDash = trimmed.includes("-");
  const start = match[1] ? Number.parseInt(match[1], 10) : 1;
  const rawEnd = hasDash
    ? (match[2] ? Number.parseInt(match[2], 10) : totalPages)
    : start;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(rawEnd) || start < 1 || rawEnd < start) {
    throw new CliError("usage", `Invalid page range ${JSON.stringify(trimmed)}. Start page must be >= 1 and <= end page.`);
  }
  if (totalPages <= 0 || start > totalPages) {
    throw new CliError(
      "usage",
      `Page range ${trimmed} is out of bounds for this ${totalPages}-page task sheet.`,
      undefined,
      totalPages <= 1 ? "Use `--outline` or `--section` to read specific parts." : undefined,
    );
  }
  return { start, end: Math.min(rawEnd, totalPages) };
}

/**
 * Re-opens a cross-page fence at the start of a sliced page run. When the fence originally lived inside
 * an omitted list container (`containerIndent > 0`), strips `containerIndent` columns from the opening
 * fence and continuation lines through its closing fence so the standalone slice balances in CommonMark.
 */
function reopenCrossPageFence(body: string, initialFence: FenceState): { readonly body: string; readonly stillOpen: boolean } {
  const dedent = initialFence.containerIndent;
  const openingLine = dedent > 0 ? dedentColumns(initialFence.openingLine, dedent) : initialFence.openingLine;
  const lines = body.split("\n");
  const out: string[] = [openingLine];
  let active: FenceState | undefined = initialFence;
  for (const line of lines) {
    if (active) {
      if (!isBlankLine(line) && active.containerIndent > 0 && leadingIndentColumns(line) < active.containerIndent) {
        // List container exited before a closing fence; close the reopened standalone fence before emitting this line.
        out.push(active.char.repeat(active.length));
        active = undefined;
        out.push(line);
        continue;
      }
      const fence = advanceFenceState(line, active, active.containerIndent);
      out.push(dedent > 0 ? dedentColumns(line, dedent) : line);
      if (fence.isFenceLine) active = fence.nextFence;
    } else {
      out.push(line);
    }
  }
  return { body: out.join("\n"), stillOpen: active !== undefined };
}

/** Applies optional outline, page-range, or section slicing to a cleaned task sheet Markdown string. */
export function sliceTaskSheetMarkdown(
  markdown: string,
  options: TaskReadSliceOptions | undefined,
  meta?: {
    readonly title?: string | undefined;
    readonly pages?: number | undefined;
    readonly pageTexts?: readonly string[] | undefined;
    readonly hasWrapperTitle?: boolean | undefined;
    readonly paginated?: boolean | undefined;
  },
): string {
  if (!options) return markdown;
  const wantOutline = options.outline === true;
  const sectionQuery = options.section?.trim();
  const pageSpec = options.pages?.trim();
  if (options.section !== undefined && !sectionQuery) {
    throw new CliError("usage", "section query must not be empty");
  }
  if (options.pages !== undefined && !pageSpec) {
    throw new CliError("usage", "page range must not be empty");
  }
  if (wantOutline && (sectionQuery || pageSpec)) {
    throw new CliError("usage", "--outline cannot be combined with --section or --pages.");
  }

  const rawPageTexts = meta?.pageTexts && meta.pageTexts.length > 0 ? meta.pageTexts : undefined;
  const pageTexts = meta?.pages === 1 && rawPageTexts && rawPageTexts.length > 1
    ? [rawPageTexts.filter((page) => page.length > 0).join("\n\n")]
    : rawPageTexts;
  const totalPages = meta?.pages ?? pageTexts?.length;

  if (wantOutline) {
    return formatMarkdownOutline(markdown, totalPages, pageTexts, {
      title: meta?.title,
      hasWrapperTitle: meta?.hasWrapperTitle,
    });
  }

  let current = markdown;
  let sectionHasWrapperTitle = meta?.hasWrapperTitle === true;
  let initialFence: FenceState | undefined;
  if (pageSpec) {
    if (meta?.paginated === false) {
      throw new CliError(
        "upstream_contract",
        "Page-range slicing is unavailable for this task sheet because page boundaries could not be determined.",
        undefined,
        "Use `outline: true` or `section` to read specific parts.",
      );
    }
    const fallbackPage = pageTexts
      ? undefined
      : trimEdgeBlankLines(markdown.split("\n"), !computeBlockStateAfter([markdown]).activeFence);
    const pagesArray = pageTexts ?? [fallbackPage!];
    const { start, end } = parsePageRange(pageSpec, pagesArray.length);
    const beforeState = start > 1 ? computeBlockStateAfter(pagesArray.slice(0, start - 1)) : undefined;
    initialFence = beforeState?.activeFence;
    const selectedPages = pagesArray.slice(start - 1, end);
    const body = selectedPages.filter((page) => page.length > 0).join("\n\n");
    if (sectionQuery) {
      // Run section extraction directly on the sliced page body with cross-page fence state preserved.
      return extractMarkdownSection(body, sectionQuery, { hasWrapperTitle: false, initialFence });
    }
    let renderedBody = body;
    if (renderedBody) {
      let reopenedStillOpen = false;
      if (initialFence) {
        const reopened = reopenCrossPageFence(renderedBody, initialFence);
        renderedBody = reopened.body;
        reopenedStillOpen = reopened.stillOpen;
      }
      const afterState = computeBlockStateAfter(selectedPages, beforeState);
      if (afterState.activeFence && end < pagesArray.length) {
        // Close any fence continuing onto an omitted later page so the sliced page stays valid Markdown.
        const closeIndent = reopenedStillOpen && initialFence && initialFence.containerIndent > 0
          ? 0
          : afterState.activeFence.containerIndent;
        const closing = `${" ".repeat(closeIndent)}${afterState.activeFence.char.repeat(afterState.activeFence.length)}`;
        renderedBody = renderedBody.endsWith("\n") ? `${renderedBody}${closing}` : `${renderedBody}\n${closing}`;
      }
    }
    const label = start === end ? `page ${start} of ${pagesArray.length}` : `pages ${start}-${end} of ${pagesArray.length}`;
    const heading = meta?.title ? `# ${meta.title} (${label})\n\n` : "";
    current = `${heading}${renderedBody || "(empty page)"}\n`;
    sectionHasWrapperTitle = heading.length > 0;
  }

  if (sectionQuery) {
    return extractMarkdownSection(current, sectionQuery, { hasWrapperTitle: sectionHasWrapperTitle, initialFence });
  }

  return current;
}

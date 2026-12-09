import assert from "node:assert/strict";

import { CliError } from "../src/errors.js";
import {
  cleanExtractedMarkdown,
  extractMarkdownSection,
  formatMarkdownOutline,
  parseMarkdownHeadings,
  parsePageRange,
  sliceTaskSheetMarkdown,
  splitAndCleanPages,
} from "../src/markdown-slice.js";
import { pdfToMarkdown, pdfToMarkdownDocument } from "../src/pdf.js";
import { multiPageTextPdf, textPdf } from "./pdf-fixture.js";

export async function test_pdf_to_markdown_preserves_page_text_without_external_tools(): Promise<void> {
  const result = await pdfToMarkdown(textPdf(["Hello agent", "Second line"]), "FIT9999 P1 Task Sheet");
  assert.deepEqual(result, {
    pages: 1,
    markdown: "# FIT9999 P1 Task Sheet\n\nHello agent Second line\n",
  });
}

export async function test_pdf_to_markdown_rejects_malformed_and_textless_documents(): Promise<void> {
  await assert.rejects(
    pdfToMarkdown(new TextEncoder().encode("%PDF-not-a-document"), "Broken"),
    (error) => error instanceof CliError && error.category === "upstream_contract" && /could not be converted/i.test(error.message),
  );
  await assert.rejects(
    pdfToMarkdown(textPdf([]), "Blank"),
    (error) => error instanceof CliError && error.category === "upstream_contract" && /no extractable text/i.test(error.message),
  );
}

export async function test_pdf_to_markdown_rejects_oversized_documents_before_reading_pages(): Promise<void> {
  let readPages = false;
  let cleanupCalls = 0;
  let destroyCalls = 0;
  await assert.rejects(
    pdfToMarkdown(new Uint8Array(), "Too long", async (_bytes, callbacks) => {
      callbacks.documentParsed({
        numPages: 201,
        cleanup: () => { cleanupCalls += 1; },
        destroy: () => { destroyCalls += 1; },
      });
      readPages = true;
      return "Too late";
    }),
    (error) => error instanceof CliError && error.category === "upstream_contract" && /between 1 and 200/i.test(error.message),
  );
  assert.equal(readPages, false);
  assert.equal(cleanupCalls, 1);
  assert.equal(destroyCalls, 1);
}

export async function test_pdf_to_markdown_removes_c1_terminal_controls(): Promise<void> {
  const result = await pdfToMarkdown(textPdf(["Readable"]), "Safe\u009b31m title");
  assert.equal(result.markdown, "# Safe31m title\n\nReadable\n");
}

export async function test_pdf_cleaning_strips_artifacts_and_preserves_code_fences(): Promise<void> {
  const raw = [
    "##### +",
    "## C++ Basics",
    "Zero\u200Bwidth\uFEFFand\u00ADsoft\u00A0space   gap   here.",
    "![logo](data:image/png;base64,AAAA1111BBBB2222CCCC3333DDDD4444EEEE5555)",
    "",
    "",
    "",
    "```cpp",
    "# comment inside fence",
    "int   x   =   1;",
    "```",
    "<!-- PAGE_BREAK -->",
    "## Submission",
    "Turn in main.cpp.  ",
  ].join("\n");

  const doc = await pdfToMarkdownDocument(new Uint8Array(), "FIT1045 2.1P Task Sheet", async (_bytes, callbacks) => {
    callbacks.documentParsed({ numPages: 2 });
    return raw;
  });

  assert.equal(doc.pages, 2);
  assert.equal(doc.pageTexts.length, 2);
  assert.equal(doc.pageRanges.length, 2);
  assert.doesNotMatch(doc.markdown, /##### \+|PAGE_BREAK|\u200B|\uFEFF|\u00AD|data:image|\n{3,}/u);
  assert.match(doc.markdown, /## C\+\+ Basics/u, "legitimate headings containing symbols plus letters must survive");
  assert.match(doc.markdown, /Zerowidthandsoft\u00A0space   gap   here\./u, "NBSP and horizontal spaces inside lines must be preserved verbatim");
  assert.match(doc.markdown, /\[inline image omitted\]/u);
  assert.match(doc.markdown, /int   x   =   1;/u, "indentation and spacing inside code fences must remain intact");
  assert.equal(doc.markdown.slice(doc.pageRanges[1]![0], doc.pageRanges[1]![1]), "## Submission\nTurn in main.cpp.  ");
}

export async function test_markdown_outline_section_and_page_range_slicing(): Promise<void> {
  const md = [
    "# FIT2004 1.1P Task Sheet",
    "",
    "## 1. Overview",
    "Implement Dijkstra's algorithm.",
    "",
    "## 2. Requirements",
    "Must run in O(E log V).",
    "",
    "### 2.1 Input Format",
    "Adjacency list.",
    "",
    "```python",
    "# Fake heading inside code",
    "```",
    "",
    "## 3. Submission",
    "Upload graph.py.",
    "",
  ].join("\n");

  const cleaned = cleanExtractedMarkdown("  - nested   item   \n\n\n\nnext  line  ");
  assert.equal(cleaned, "  - nested   item   \n\nnext  line  ");

  const outline = formatMarkdownOutline(md, 3, undefined, { hasWrapperTitle: true });
  assert.match(outline, /FIT2004 1\.1P Task Sheet — Outline \(3 pages/u);
  assert.match(outline, /- 1\. Overview/u);
  assert.match(outline, /  - 2\.1 Input Format/u);
  assert.doesNotMatch(outline, /Fake heading inside code/u);

  const req = extractMarkdownSection(md, "requirements", { hasWrapperTitle: true });
  assert.match(req, /## 2\. Requirements/u);
  assert.match(req, /### 2\.1 Input Format/u);
  assert.doesNotMatch(req, /## 3\. Submission/u);

  assert.throws(() => extractMarkdownSection(md, "Rubric", { hasWrapperTitle: true }), (error) => error instanceof CliError && error.category === "not_found" && /Available sections:/u.test(error.message));

  assert.deepEqual(parsePageRange("2", 5), { start: 2, end: 2 });
  assert.deepEqual(parsePageRange("2-4", 5), { start: 2, end: 4 });
  assert.deepEqual(parsePageRange("3-", 5), { start: 3, end: 5 });
  assert.deepEqual(parsePageRange("-2", 5), { start: 1, end: 2 });
  assert.throws(() => parsePageRange("6-7", 5), (error) => error instanceof CliError && error.category === "usage");
  assert.throws(() => parsePageRange("bad", 5), (error) => error instanceof CliError && error.category === "usage");

  const pageSlice = sliceTaskSheetMarkdown(md, { pages: "2" }, {
    title: "FIT2004 1.1P Task Sheet",
    pageTexts: ["Page one content", "Page two content"],
  });
  assert.match(pageSlice, /# FIT2004 1\.1P Task Sheet \(page 2 of 2\)/u);
  assert.match(pageSlice, /Page two content/u);
  assert.doesNotMatch(pageSlice, /Page one content/u);
  assert.throws(() => sliceTaskSheetMarkdown(md, { outline: true, pages: "1" }), CliError);
}

export function test_markdown_cleaning_preserves_inline_code_cross_page_fences_and_opening_h1(): void {
  // 1. Horizontal spaces and inline code spans (single and multi-backtick) are preserved verbatim.
  const cleanedInline = cleanExtractedMarkdown(
    "Run   `printf   \"a  b\"`   and   ``foo `  bar  ` baz``   now.",
  );
  assert.equal(cleanedInline, "Run   `printf   \"a  b\"`   and   ``foo `  bar  ` baz``   now.");

  // 2. Fenced code block spanning a genuine `\f` page break stays fenced on page 2 and closes cleanly.
  const crossPageRaw = [
    "## Example",
    "```python",
    "a   =   1",
    "\f",
    "# comment on page 2",
    "b   =   2",
    "```",
    "## Submission",
    "Upload   main.py.",
  ].join("\n");
  const split = splitAndCleanPages(crossPageRaw);
  assert.equal(split.hasPageBoundaries, true);
  assert.equal(split.pageTexts.length, 2);
  assert.match(split.pageTexts[1]!, /# comment on page 2\nb   =   2\n```/u, "code on page 2 must stay inside the active fence");
  assert.match(split.pageTexts[1]!, /## Submission\nUpload   main\.py\./u, "prose after closing fence on page 2 preserves spacing verbatim");

  const crossOutline = formatMarkdownOutline(split.markdown, split.pages, split.pageTexts);
  assert.match(crossOutline, /- Example/u);
  assert.match(crossOutline, /- Submission/u, "headings after a cross-page code fence must remain visible");
  assert.doesNotMatch(crossOutline, /comment on page 2/u);

  // 3. Real opening H1 heading (when hasWrapperTitle is false/omitted) is NEVER hidden from outline or section.
  const realH1Doc = "# Overview\nFirst section body.\n\n## Details\nSecond section body.";
  const outline = formatMarkdownOutline(realH1Doc, undefined, undefined, { title: "FIT1061-1.1P.pdf", hasWrapperTitle: false });
  assert.match(outline, /# FIT1061-1\.1P\.pdf — Outline/u);
  assert.match(outline, /- Overview/u, "real opening H1 must appear in outline");
  assert.match(outline, /  - Details/u);

  const overview = extractMarkdownSection(realH1Doc, "Overview", { hasWrapperTitle: false });
  assert.match(overview, /# Overview\nFirst section body\./u, "real opening H1 must be extractable by section");

  // 4. Ordinary headings like `## Page 2 instructions` are NEVER mistaken for PDF page breaks.
  const headingDoc = splitAndCleanPages("## Overview\nIntro.\n\n## Page 2 instructions\nFollow these steps.");
  assert.equal(headingDoc.hasPageBoundaries, false, "ordinary Page N headings must not split as PDF page breaks");
  assert.equal(headingDoc.pageTexts.length, 1);

  // 5. Combining `pages` and `section` preserves cross-page fence state from page 1 into page 2.
  const page2Submission = sliceTaskSheetMarkdown(split.markdown, { pages: "2", section: "Submission" }, {
    title: "FIT1045 2.1P Task Sheet",
    pageTexts: split.pageTexts,
    paginated: true,
  });
  assert.equal(page2Submission, "## Submission\nUpload   main.py.\n");
  assert.throws(
    () => sliceTaskSheetMarkdown(split.markdown, { pages: "2", section: "comment on page 2" }, {
      title: "FIT1045 2.1P Task Sheet",
      pageTexts: split.pageTexts,
      paginated: true,
    }),
    (error) => error instanceof CliError && error.category === "not_found",
    "code comments inside an open cross-page fence must not match as sections",
  );

  // 6. Multiline inline code spans, 4-space indented code blocks, and consecutive blank lines inside fences stay verbatim,
  // while 3+ consecutive blank lines outside code fences collapse to a single blank line.
  const multilineInline = cleanExtractedMarkdown("See   `a   \n  b   c`   done   ");
  assert.equal(multilineInline, "See   `a   \n  b   c`   done   ", "multiline inline code and horizontal spaces must stay verbatim");

  const indentedCode = cleanExtractedMarkdown("Intro:   \n\n    x   =   1\n    y   =   2\n\n\n\nAfter   gap   ");
  assert.equal(indentedCode, "Intro:   \n\n    x   =   1\n    y   =   2\n\nAfter   gap   ", "indented code and line spaces must stay verbatim while blank runs collapse");

  const blankLinesInFence = cleanExtractedMarkdown("```python\nx   =   1\n\n\ny   =   2\n```\n\n\nAfter   gap");
  assert.equal(blankLinesInFence, "```python\nx   =   1\n\n\ny   =   2\n```\n\nAfter   gap", "consecutive blank lines inside code fences must stay verbatim");

  // 7. A line starting with triple-backtick inline code (```inline```) must NOT open an unclosed code fence.
  const inlineTripleBackticks = cleanExtractedMarkdown("```inline   code```\n## Heading\nText   with   spaces");
  assert.equal(inlineTripleBackticks, "```inline   code```\n## Heading\nText   with   spaces");
  assert.equal(parseMarkdownHeadings(inlineTripleBackticks).length, 1);

  // 8. Backslash-escaped backticks and inline code are never altered by cleaning.
  assert.equal(
    cleanExtractedMarkdown("Use   \\`not   code\\`   and   \\\\`real   code`   and   \\``also   code`   and   `inside   \\`   end"),
    "Use   \\`not   code\\`   and   \\\\`real   code`   and   \\``also   code`   and   `inside   \\`   end",
  );

  // 9. Top-level 4-space indented list-looking lines and nested lists preserve spacing verbatim while collapsing excess blank lines.
  const topLevelIndentedListCode = cleanExtractedMarkdown("Example:\n\n    - list-looking   code\n    1. numbered   code\n\n\nAfter   gap");
  assert.equal(
    topLevelIndentedListCode,
    "Example:\n\n    - list-looking   code\n    1. numbered   code\n\nAfter   gap",
  );
  const nestedListThenCode = cleanExtractedMarkdown("- Outer   item\n\n    - nested   item\n\n\nNext   paragraph:\n\n    - code   again");
  assert.equal(
    nestedListThenCode,
    "- Outer   item\n\n    - nested   item\n\nNext   paragraph:\n\n    - code   again",
  );

  // 10. Section slicing that ends mid-fence (e.g. page 1 of a cross-page fence) preserves trailing spaces and blank lines.
  const openFencePageRaw = [
    "## Example",
    "```python",
    "a   =   1   ",
    "",
    "\f",
    "b   =   2",
    "```",
  ].join("\n");
  const openFenceSplit = splitAndCleanPages(openFencePageRaw);
  const page1Example = sliceTaskSheetMarkdown(openFenceSplit.markdown, { pages: "1", section: "Example" }, {
    title: "FIT1045 2.1P Task Sheet",
    pageTexts: openFenceSplit.pageTexts,
    paginated: true,
  });
  assert.equal(
    page1Example,
    "## Example\n```python\na   =   1   \n\n",
    "section ending inside an open fenced code block must preserve trailing spaces and blank lines",
  );

  // 11. CommonMark list content indent columns preserve indented code verbatim and never mistake 4-space indented headings for ATX headings.
  assert.equal(
    cleanExtractedMarkdown("123. Step\n\n    - a   b  "),
    "123. Step\n\n    - a   b  ",
  );
  assert.deepEqual(
    parseMarkdownHeadings("123. Step\n\n    ## Indented code\n\n## Real"),
    [{ level: 2, title: "Real", startLine: 4, endLine: 5, chars: 7 }],
    "4 spaces after `123. ` (content indent 5) exits the list as top-level indented code, not a heading",
  );

  // 12. Unicode line/paragraph separators (\u2028, \u2029) never throw during cleaning, heading parsing, or slicing.
  const unicodeSepRaw = "## Part 1\u2028Overview\nStep   one\u2028step   two\nNext\u2029line   here\n<!-- PAGE_BREAK -->\n## Part 2\nDone\u2028now.";
  assert.equal(
    cleanExtractedMarkdown("Step   one\u2028step   two\nNext\u2029line   here"),
    "Step   one\u2028step   two\nNext\u2029line   here",
    "Unicode U+2028/U+2029 separators must not crash line cleanup",
  );
  const unicodeSplit = splitAndCleanPages(unicodeSepRaw);
  const unicodeOutline = sliceTaskSheetMarkdown(unicodeSplit.markdown, { outline: true }, {
    title: "FIT1045 1.1P Task Sheet",
    pageTexts: unicodeSplit.pageTexts,
    paginated: true,
  });
  assert.match(unicodeOutline, /Part 1\u2028Overview/u);
  const unicodeSection = sliceTaskSheetMarkdown(unicodeSplit.markdown, { section: "Part 1" }, {
    pageTexts: unicodeSplit.pageTexts,
    paginated: true,
  });
  assert.match(unicodeSection, /Step   one\u2028step   two/u);

  // 13. Slicing `pages: "2"` across a cross-page fence re-opens the opening fence from page 1 so the closing fence balances.
  const tildeCrossPage = [
    "## Code",
    "~~~python",
    "print(1)",
    "\f",
    "print(2)",
    "~~~",
    "",
    "## Output",
    "Submit   PDF.",
  ].join("\n");
  const tildeSplit = splitAndCleanPages(tildeCrossPage);
  const page2Sliced = sliceTaskSheetMarkdown(tildeSplit.markdown, { pages: "2" }, {
    title: "FIT1045 2.1P Task Sheet",
    pageTexts: tildeSplit.pageTexts,
    paginated: true,
  });
  assert.match(page2Sliced, /~~~python\nprint\(2\)\n~~~\n\n## Output\nSubmit   PDF\.\n$/u, "pages: '2' must re-open ~~~python before print(2) so ~~~ closes cleanly");
  const page2Headings = parseMarkdownHeadings(page2Sliced);
  assert.ok(
    page2Headings.some((heading) => heading.title === "Output"),
    "## Output after a re-opened cross-page fence must remain a top-level heading outside any fence",
  );

  // Also verify pages: "1" closes an open fence continuing onto omitted page 2.
  const page1Sliced = sliceTaskSheetMarkdown(tildeSplit.markdown, { pages: "1" }, {
    title: "FIT1045 2.1P Task Sheet",
    pageTexts: tildeSplit.pageTexts,
    paginated: true,
  });
  assert.match(page1Sliced, /~~~python\nprint\(1\)\n~~~\n$/u, "pages: '1' must close an open fence that continues onto omitted page 2");

  // 14. CommonMark §5.2: >=5 spaces after a list marker begins an indented code block on the first line.
  assert.equal(
    cleanExtractedMarkdown("-     a   b  "),
    "-     a   b  ",
    "unordered list item with >=5 spaces after marker must preserve first-line indented code verbatim",
  );
  assert.equal(
    cleanExtractedMarkdown("1.     a   b  "),
    "1.     a   b  ",
    "ordered list item with >=5 spaces after marker must preserve first-line indented code verbatim",
  );
  assert.equal(
    cleanExtractedMarkdown("-     a   b  \n      c   d  \n\n\nNext   prose"),
    "-     a   b  \n      c   d  \n\nNext   prose",
    "continuation lines of a first-line list indented code block must stay verbatim while blank runs collapse",
  );

  // 15. Container-indented fenced code blocks nested inside list items carry across pages and re-open cleanly on pages: '2'.
  const nestedFenceRaw = "- Item\n\n    ~~~python\n    a   b  \f    c   d  \n    ~~~\n\n## Output";
  const nestedSplit = splitAndCleanPages(nestedFenceRaw);
  assert.equal(nestedSplit.hasPageBoundaries, true);
  assert.equal(nestedSplit.pageTexts[0], "- Item\n\n    ~~~python\n    a   b  ");
  assert.equal(nestedSplit.pageTexts[1], "    c   d  \n    ~~~\n\n## Output");
  const nestedPage2 = sliceTaskSheetMarkdown(nestedSplit.markdown, { pages: "2" }, {
    title: "FIT1045 2.1P Task Sheet",
    pageTexts: nestedSplit.pageTexts,
    paginated: true,
  });
  assert.match(
    nestedPage2,
    /~~~python\n  c   d  \n  ~~~\n\n## Output\n$/u,
    "pages: '2' on a list-nested cross-page fence must re-open at valid standalone indent and balance the closing fence",
  );
  assert.deepEqual(
    parseMarkdownHeadings(nestedPage2).map((heading) => heading.title),
    ["FIT1045 2.1P Task Sheet (page 2 of 2)", "Output"],
    "## Output after a re-opened list-nested fence must remain a real heading outside any fence",
  );

  // 16. CommonMark §4.5: closing fences only allow trailing ASCII spaces/tabs, never Unicode \u2028/\u2029.
  const unicodeFenceRaw = "~~~python\n~~~\u2028\n## Inside\n~~~\n\n## Output";
  const unicodeFenceCleaned = cleanExtractedMarkdown(unicodeFenceRaw);
  assert.deepEqual(
    parseMarkdownHeadings(unicodeFenceCleaned).map((heading) => heading.title),
    ["Output"],
    "~~~\\u2028 must NOT close a fenced code block or expose ## Inside as a heading",
  );

  // 17. List-marker-line fences (`- ~~~python`, `1. ```js`, chained `- - ~~~python`) open and close cleanly.
  const listLineFenceRaw = "- ~~~python\n  a   b  \n  ~~~\n\n## Output";
  const listLineFenceCleaned = cleanExtractedMarkdown(listLineFenceRaw);
  assert.equal(listLineFenceCleaned, listLineFenceRaw, "code inside a list-marker-line fence must remain verbatim");
  assert.deepEqual(
    parseMarkdownHeadings(listLineFenceCleaned).map((heading) => heading.title),
    ["Output"],
    "closing fence inside `- ~~~python` must close the block so ## Output stays a top-level heading",
  );
  assert.equal(
    sliceTaskSheetMarkdown(listLineFenceCleaned, { section: "Output" }),
    "## Output\n",
    "{ section: 'Output' } must find ## Output after a list-marker-line fence",
  );
  const chainedListFenceRaw = "- - ~~~python\n    a   b  \n    ~~~\n\n## Output";
  assert.deepEqual(
    parseMarkdownHeadings(cleanExtractedMarkdown(chainedListFenceRaw)).map((heading) => heading.title),
    ["Output"],
    "chained list-marker-line fences (`- - ~~~python`) must open and close cleanly",
  );
  const crossPageListLineFence = splitAndCleanPages("- ~~~python\n  a   b  \n\f\n  c   d  \n  ~~~\n\n## Output");
  const crossPageListPage2 = sliceTaskSheetMarkdown(crossPageListLineFence.markdown, { pages: "2" }, {
    title: "FIT1045 2.1P Task Sheet",
    pageTexts: crossPageListLineFence.pageTexts,
    paginated: true,
  });
  assert.match(crossPageListPage2, /~~~python\nc   d  \n~~~\n\n## Output\n$/u);
  assert.equal(
    sliceTaskSheetMarkdown(crossPageListLineFence.markdown, { pages: "2", section: "Output" }, {
      title: "FIT1045 2.1P Task Sheet",
      pageTexts: crossPageListLineFence.pageTexts,
      paginated: true,
    }),
    "## Output\n",
  );

  // 18. NBSP (\u00A0) and zero-width chars inside fenced code blocks are NEVER rewritten into valid closing fences.
  const nbspFenceRaw = "~~~python\n~~~\u00A0\n## Inside\n~~~\n\n## Output";
  const nbspFenceCleaned = cleanExtractedMarkdown(nbspFenceRaw);
  assert.equal(nbspFenceCleaned, nbspFenceRaw, "NBSP inside a fenced code block must remain intact");
  assert.deepEqual(
    parseMarkdownHeadings(nbspFenceCleaned).map((heading) => heading.title),
    ["Output"],
    "~~~\\u00A0 must NOT become a closing fence or expose ## Inside as a heading",
  );
  const zwspFenceRaw = "~~~python\n~~~\u200B\n## Inside\n~~~\n\n## Output";
  const zwspFenceCleaned = cleanExtractedMarkdown(zwspFenceRaw);
  assert.equal(zwspFenceCleaned, zwspFenceRaw, "zero-width chars inside a fenced code block must remain intact");
  assert.deepEqual(
    parseMarkdownHeadings(zwspFenceCleaned).map((heading) => heading.title),
    ["Output"],
    "~~~\\u200B must NOT become a closing fence or expose ## Inside as a heading",
  );

  // 19. Section and single-page slicing trims ONLY leading/trailing blank lines, never trailing horizontal spaces on non-blank lines.
  const trailingSpaceSection = sliceTaskSheetMarkdown("## Code\n\n-     a   b  \n\n## Output", { section: "Code" });
  assert.equal(
    trailingSpaceSection,
    "## Code\n\n-     a   b  \n",
    "section slicing must preserve trailing horizontal spaces on `-     a   b  `",
  );
  const trailingSpacePage1 = sliceTaskSheetMarkdown("## Code\n\n-     a   b  \n", { pages: "1" });
  assert.equal(
    trailingSpacePage1,
    "## Code\n\n-     a   b  \n",
    "page slicing without pageTexts must preserve trailing horizontal spaces on `-     a   b  `",
  );

  // 20. Literal `<!-- PAGE_BREAK -->` inside fenced/indented code blocks is NEVER stripped or split into phantom pages.
  const literalBreakFenceRaw = "- ~~~html\n  <!-- PAGE_BREAK -->\n  ~~~";
  const literalBreakSplit = splitAndCleanPages(literalBreakFenceRaw);
  assert.equal(literalBreakSplit.hasPageBoundaries, false);
  assert.equal(literalBreakSplit.pageTexts.length, 1, "literal PAGE_BREAK inside a fence must stay 1 page");
  assert.equal(literalBreakSplit.markdown, literalBreakFenceRaw, "literal PAGE_BREAK inside a fence must stay verbatim");
  assert.throws(
    () => sliceTaskSheetMarkdown(literalBreakSplit.markdown, { pages: "2" }, {
      pages: 1,
      pageTexts: literalBreakSplit.pageTexts,
    }),
    (error) => error instanceof CliError && error.category === "usage",
    "requesting page 2 on a 1-page document containing literal PAGE_BREAK inside a fence must fail as out of range",
  );
}

export async function test_single_page_pdf_preserves_literal_page_break_inside_fence_and_rejects_page_2(): Promise<void> {
  const raw = "- ~~~html\n  <!-- PAGE_BREAK -->\n  ~~~";
  const doc = await pdfToMarkdownDocument(new Uint8Array(), "FIT1045 1.1P Task Sheet", async (_bytes, callbacks) => {
    callbacks.documentParsed({ numPages: 1 });
    return raw;
  });

  assert.equal(doc.pages, 1);
  assert.equal(doc.pageTexts.length, 1);
  assert.equal(doc.pageTexts[0], raw, "literal PAGE_BREAK inside a list-line html fence must be preserved verbatim");
  assert.equal(doc.markdown, `# FIT1045 1.1P Task Sheet\n\n${raw}\n`);
  assert.throws(
    () => sliceTaskSheetMarkdown(doc.markdown, { pages: "2" }, {
      title: "FIT1045 1.1P Task Sheet",
      pages: doc.pages,
      pageTexts: doc.pageTexts,
      hasWrapperTitle: true,
      paginated: true,
    }),
    (error) => error instanceof CliError && error.category === "usage",
    "requesting page 2 on a 1-page PDF must reject as out of bounds",
  );

  // Even literal `<!-- PAGE_BREAK -->` in prose on a 1-page PDF must never fabricate a phantom page 2.
  const proseDoc = await pdfToMarkdownDocument(new Uint8Array(), "FIT1045 1.2P Task Sheet", async (_bytes, callbacks) => {
    callbacks.documentParsed({ numPages: 1 });
    return "Before\n<!-- PAGE_BREAK -->\nAfter";
  });
  assert.equal(proseDoc.pages, 1);
  assert.equal(proseDoc.pageTexts.length, 1);
  assert.equal(proseDoc.pageTexts[0], "Before\n<!-- PAGE_BREAK -->\nAfter");
}

export async function test_multipage_pdf_column0_page_breaks_across_fences_and_indented_code_after_heading(): Promise<void> {
  // 1. Real 4-page PDF through @opendocsg/pdf2md whose fence spans physical pages 1-3 via column-0 `<!-- PAGE_BREAK -->`.
  const fourPagePdf = multiPageTextPdf([["~~~html"], ["example"], ["~~~"], ["After the fence"]]);
  const realDoc = await pdfToMarkdownDocument(fourPagePdf, "FIT1045 2.1P Task Sheet");
  assert.equal(realDoc.pages, 4);
  assert.equal(realDoc.pageTexts.length, 4, "real 4-page PDF must split cleanly into 4 pageTexts even across an open fence");
  assert.equal(realDoc.pageTexts[2], "~~~", "pdf2md's synthetic `## ~~~` closing fence must be restored to `~~~`");
  const realPage2 = sliceTaskSheetMarkdown(realDoc.markdown, { pages: "2" }, {
    title: "FIT1045 2.1P Task Sheet",
    pages: realDoc.pages,
    pageTexts: realDoc.pageTexts,
    hasWrapperTitle: true,
    paginated: true,
  });
  assert.match(realPage2, /^# FIT1045 2\.1P Task Sheet \(page 2 of 4\)\n\n~~~html\nexample/u);
  assert.match(realPage2, /\n~~~\n$/u, "sliced page 2 must re-open ~~~html and close ~~~ cleanly");
  const realPage4 = sliceTaskSheetMarkdown(realDoc.markdown, { pages: "4" }, {
    title: "FIT1045 2.1P Task Sheet",
    pages: realDoc.pages,
    pageTexts: realDoc.pageTexts,
    hasWrapperTitle: true,
    paginated: true,
  });
  assert.equal(
    realPage4,
    "# FIT1045 2.1P Task Sheet (page 4 of 4)\n\nAfter the fence\n",
    "page 4 after the closed fence must render as normal text, not wrapped in ~~~html",
  );
  assert.equal(
    cleanExtractedMarkdown("~~~python\n## ~~~\n~~~"),
    "~~~python\n## ~~~\n~~~",
    "raw Markdown comments like `## ~~~` inside fences must stay untouched outside defaultConverter()",
  );

  // Also test exact clean 4-page converter output spanning pages 1-3 and closing on page 3.
  const cleanFourPage = await pdfToMarkdownDocument(new Uint8Array(), "FIT1045 2.2P Task Sheet", async (_bytes, callbacks) => {
    callbacks.documentParsed({ numPages: 4 });
    return "~~~html\n<!-- PAGE_BREAK -->\nexample\n<!-- PAGE_BREAK -->\n~~~\n<!-- PAGE_BREAK -->\nAfter the fence";
  });
  assert.equal(cleanFourPage.pages, 4);
  assert.equal(cleanFourPage.pageTexts.length, 4);
  assert.equal(
    sliceTaskSheetMarkdown(cleanFourPage.markdown, { pages: "2" }, {
      title: "FIT1045 2.2P Task Sheet",
      pages: cleanFourPage.pages,
      pageTexts: cleanFourPage.pageTexts,
      hasWrapperTitle: true,
      paginated: true,
    }),
    "# FIT1045 2.2P Task Sheet (page 2 of 4)\n\n~~~html\nexample\n~~~\n",
  );
  assert.equal(
    sliceTaskSheetMarkdown(cleanFourPage.markdown, { pages: "4" }, {
      title: "FIT1045 2.2P Task Sheet",
      pages: cleanFourPage.pages,
      pageTexts: cleanFourPage.pageTexts,
      hasWrapperTitle: true,
      paginated: true,
    }),
    "# FIT1045 2.2P Task Sheet (page 4 of 4)\n\nAfter the fence\n",
  );

  // 2. CommonMark §4.4: 4-space indented code immediately after an ATX heading (without a blank line)
  // preserves `    <!-- PAGE_BREAK -->` verbatim both WITH and WITHOUT `expectedPages`.
  const headingIndentedRaw = "## Instructions\n    <!-- PAGE_BREAK -->\n\n<!-- PAGE_BREAK -->\nNext real page";
  for (const options of [{ expectedPages: 2 }, undefined]) {
    const split = splitAndCleanPages(headingIndentedRaw, options);
    assert.equal(split.hasPageBoundaries, true);
    assert.equal(split.pageTexts.length, 2, "must split into exactly 2 pages, never on indented code after ATX heading");
    assert.equal(
      split.pageTexts[0],
      "## Instructions\n    <!-- PAGE_BREAK -->",
      "indented `    <!-- PAGE_BREAK -->` immediately after `## Instructions` must remain verbatim on page 1",
    );
    assert.equal(split.pageTexts[1], "Next real page");
  }
}

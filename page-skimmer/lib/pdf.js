// PDFs: Chrome shows them in its own viewer, which no extension can script, so the panel fetches the file itself and
// reads its text with pdf.js (vendored in lib/vendor/pdfjs). Sentences carry their page number; there are no page
// highlights, and clicking a sentence opens its page in the viewer (#page=N).

import * as pdfjs from "./vendor/pdfjs/pdf.min.mjs";
import { splitSentences } from "./sentences.js";

pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("lib/vendor/pdfjs/pdf.worker.min.mjs");

const MAX_SENTENCES = 2000;

// True when the address looks like a PDF. Others are checked by content type when the page can't be scripted.
export function looksLikePdf(url) {
  try {
    const u = new URL(url);
    return /\.pdf$/i.test(u.pathname) || (/(^|\.)arxiv\.org$/.test(u.hostname) && u.pathname.startsWith("/pdf/"));
  } catch { return false; }
}

export async function isPdf(url) {
  if (looksLikePdf(url)) return true;
  try {
    const r = await fetch(url, { method: "HEAD", credentials: "include" });
    return /application\/pdf/i.test(r.headers.get("content-type") || "");
  } catch { return false; }
}

// Returns a page object shaped like content.js's: { url, host, title, sentences: [{ text, heading, pageNo }], ... }.
export async function readPdf(url) {
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) throw new Error(`could not fetch the PDF (HTTP ${res.status})`);
  const data = new Uint8Array(await res.arrayBuffer());
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  const meta = await doc.getMetadata().catch(() => null);
  const sentences = [];
  let firstText = "";
  for (let n = 1; n <= doc.numPages && sentences.length < MAX_SENTENCES; n++) {
    const page = await doc.getPage(n);
    const tc = await page.getTextContent();
    let text = "";
    for (const it of tc.items) text += (it.str || "") + (it.hasEOL ? "\n" : "");
    // Rejoin words hyphenated across lines, then treat line breaks as spaces.
    text = text.replace(/(\w)-\n(\w)/g, "$1$2").replace(/\s*\n\s*/g, " ");
    if (n === 1) firstText = text;
    for (const s of splitSentences(text)) {
      sentences.push({ text: s, heading: false, pageNo: n });
      if (sentences.length >= MAX_SENTENCES) break;
    }
  }
  const u = new URL(url);
  const title = meta?.info?.Title?.trim() || decodeURIComponent(u.pathname.split("/").pop() || u.hostname);
  const paperish = /\babstract\b/i.test(firstText.slice(0, 4000));
  const summary = paperish ? abstractOf(firstText, sentences) : null;
  return {
    summary,
    url, host: u.hostname, title, sentences, pdf: true, pages: doc.numPages,
    truncated: sentences.length >= MAX_SENTENCES,
    signals: { types: paperish ? ["ScholarlyArticle"] : [], og: "", path: u.pathname, citation: paperish },
  };
}

// A paper's abstract: the first page's text after "Abstract", up to the introduction or the keywords. Returns the
// same shape as content.js's findSummary, with the first page's sentences that hold the abstract in skip.
export function abstractOf(text, sentences) {
  const a = text.search(/\babstract\b/i);
  if (a < 0) return null;
  const rest = text.slice(a).replace(/^abstract[\s.:\u2014\u2013-]*/i, "");
  const end = rest.search(/\b(?:(?:1|I)\.?\s+)?introduction\b|\bkey ?words\b|\bindex terms\b|\bccs concepts\b/i);
  const body = rest.slice(0, end > 0 ? Math.min(end, 3000) : 2000).replace(/\s+/g, " ");
  const claims = splitSentences(body).slice(0, 12);
  if (claims.length < 2) return null;
  const skip = [];
  sentences.forEach((s, i) => {
    if (s.pageNo === 1 && (body.includes(s.text) || claims.some((c) => s.text.includes(c)))) skip.push(i);
  });
  return { kind: "abstract", claims, skip };
}

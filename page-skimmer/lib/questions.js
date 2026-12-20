// Page types, their default questions, and the user's saved questions.
//
// Storage (chrome.storage.sync):
//   types: { <type>: [question, ...] }   edited defaults for a page type (absent = the built-in list below)
//   sites: { <host>: { type, questions } }   questions saved for one site; they replace the type's defaults there

export const TYPES = {
  general: { label: "General", questions: [
    "What is this page about?",
    "What are the main points or claims?",
    "What evidence or examples support them?",
    "What conclusion or recommendation does it reach?"] },
  news: { label: "News", questions: [
    "What happened?",
    "Who is involved?",
    "When and where did it happen?",
    "Why does it matter, and what happens next?"] },
  paper: { label: "Research paper", questions: [
    "What problem does this paper address?",
    "What method or approach do the authors propose?",
    "What are the main results?",
    "How is the method evaluated, and on what data?",
    "What is the main contribution or conclusion of this work?"] },
  docs: { label: "Documentation", questions: [
    "What does this tool or feature do?",
    "How do I install or set it up?",
    "How do I use it, and what are the key options?",
    "What are the limitations, requirements or caveats?"] },
  recipe: { label: "Recipe", questions: [
    "What dish does this make, and how many does it serve?",
    "What ingredients are needed?",
    "How long does it take?",
    "What are the key steps or techniques?"] },
  product: { label: "Product", questions: [
    "What is the product and what does it do?",
    "How much does it cost?",
    "What are its key specifications?",
    "What do reviewers like or dislike about it?"] },
  discussion: { label: "Discussion", questions: [
    "What question or problem is raised?",
    "What answers or solutions are proposed?",
    "Which answer is accepted or most agreed with?",
    "What disagreements remain?"] },
};

// Guess the page type from the address and the hints content.js collects.
export function guessType(host, { types = [], og = "", path = "", citation = false } = {}) {
  const t = types.map((x) => x.toLowerCase());
  const has = (...k) => k.some((x) => t.includes(x.toLowerCase()));
  if (has("Recipe")) return "recipe";
  if (has("Product", "Offer", "AggregateOffer")) return "product";
  if (citation || has("ScholarlyArticle") || /(^|\.)(arxiv\.org|openreview\.net|aclanthology\.org|biorxiv\.org|medrxiv\.org|nature\.com|sciencedirect\.com|pubmed\.ncbi\.nlm\.nih\.gov)$/.test(host)) return "paper";
  if (has("QAPage", "DiscussionForumPosting") || /(^|\.)(reddit\.com|news\.ycombinator\.com|stackoverflow\.com|stackexchange\.com|lobste\.rs|discourse\.)/.test(host) ||
      (/(^|\.)github\.com$/.test(host) && /\/(issues|pull|discussions)\//.test(path))) return "discussion";
  if (/^(docs|developer|developers|learn|devdocs)\./.test(host) || /readthedocs|\.dev$/.test(host) || /\/(docs|documentation|reference|api|manual|guide)\b/.test(path)) return "docs";
  if (has("NewsArticle", "ReportageNewsArticle", "AnalysisNewsArticle") || og === "article" && has("NewsArticle")) return "news";
  return "general";
}

const get = (k) => chrome.storage.sync.get(k).then((r) => r[k] || {});

export async function questionsFor(host, type) {
  const sites = await get("sites");
  if (sites[host]) return { type: sites[host].type, questions: sites[host].questions, source: "site" };
  const types = await get("types");
  return { type, questions: types[type] || TYPES[type].questions, source: types[type] ? "type" : "builtin" };
}

export async function saveSite(host, type, questions) {
  const sites = await get("sites");
  sites[host] = { type, questions };
  await chrome.storage.sync.set({ sites });
}

export async function forgetSite(host) {
  const sites = await get("sites");
  delete sites[host];
  await chrome.storage.sync.set({ sites });
}

export async function saveTypeDefaults(type, questions) {
  const types = await get("types");
  types[type] = questions;
  await chrome.storage.sync.set({ types });
}

export async function resetTypeDefaults(type) {
  const types = await get("types");
  delete types[type];
  await chrome.storage.sync.set({ types });
}

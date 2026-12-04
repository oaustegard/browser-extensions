// The thread map's data: crawl a Bluesky conversation from the public AppView, then lay it out as discs.
// No DOM here, so Node can test it: the crawler takes its fetch function (xrpc) and text builder (stateOf).
//
// A conversation is a post and the replies under it. The original thread is one; each quote post starts
// another. The crawl follows replies (getPostThread) and quote posts (getQuotes) from the root, and again
// from every quote post, so a post is in the map when a chain of replies and quotes leads back to the root.
// getPostThread leaves replies out of a busy thread (191 of the 592 direct replies to one post in December
// 2026, whatever the sort), so when a backlinks function is given, the crawl also asks a backlink index
// (Constellation) for every post that names the conversation's first post as its thread root, and fetches
// the ones it is missing with getPosts.

const NOAUTH = "!no-unauthenticated";

// Crawls the conversation that `uri` belongs to: its thread root, every reply, every quote post of any of
// those, and so on. Returns { root, nodes, stats }; nodes are plain records (see addPost), root first.
export async function crawl(uri, { xrpc, stateOf, backlinks = null, max = 20000, maxRequests = 4000, concurrency = 6, signal, onProgress = () => {} }) {
  const stats = { requests: 0, failed: 0, cut: 0, quotePages: 0, linkPages: 0, fromLinks: 0, linksFailed: 0, stopped: null };
  const byUri = new Map();
  const call = async (m, params, fn = xrpc) => {
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new DOMException("stopped", "AbortError");
      stats.requests++;
      try { return await fn(m, params, { signal }); }
      catch (e) {
        if (e.name === "AbortError") throw e;
        const retry = !e.status || e.status === 429 || e.status >= 500;
        if (!retry || attempt >= 3) throw e;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
  };

  const first = (await call("app.bsky.feed.getPosts", { uris: [uri] })).posts?.[0];
  if (!first) throw new Error("That post is not on the public Bluesky API (deleted, or from an account that hides it).");
  const rootUri = first.record?.reply?.root?.uri ?? first.uri;

  function addPost(p, how) {
    let n = byUri.get(p.uri);
    if (n) return n;
    const r = p.record ?? {}, e = r.embed;
    const quoted = e?.$type === "app.bsky.embed.record" ? e.record?.uri : e?.$type === "app.bsky.embed.recordWithMedia" ? e.record?.record?.uri : null;
    n = {
      uri: p.uri, did: p.author?.did, handle: p.author?.handle ?? "", name: p.author?.displayName ?? "",
      t: Date.parse(r.createdAt ?? p.indexedAt) || 0, likes: p.likeCount ?? 0, nReplies: p.replyCount ?? 0, nQuotes: p.quoteCount ?? 0,
      text: r.text ?? "", state: stateOf(p),
      noAuth: (p.author?.labels ?? []).some((l) => l.val === NOAUTH),
      replyTo: r.reply?.parent?.uri ?? null, quoted, found: how,
      res: {},
    };
    byUri.set(p.uri, n);
    return n;
  }

  // A small work queue: thread fetches and quote pages, run a few at a time.
  const queue = [], seen = new Set();
  let running = 0, done, fail;
  const finished = new Promise((res, rej) => { done = res; fail = rej; });
  const full = () => byUri.size >= max || stats.requests >= maxRequests;
  function push(kind, u, cursor) {
    const key = `${kind} ${u} ${cursor ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    queue.push({ kind, u, cursor });
  }
  function pump() {
    if (signal?.aborted) { stats.stopped = "stopped"; return done(); }
    while (running < concurrency && queue.length) {
      if (full()) { stats.stopped = byUri.size >= max ? `stopped at ${max} posts` : `stopped at ${maxRequests} requests`; queue.length = 0; break; }
      const job = queue.shift();
      running++;
      run(job).catch((e) => { if (e.name === "AbortError") stats.stopped = "stopped"; else { stats.failed++; console.warn("crawl", job.kind, job.u, e.message); } })
        .finally(() => { running--; onProgress({ posts: byUri.size, ...stats, queued: queue.length }); pump(); });
    }
    if (!running && !queue.length) done();
  }
  function walk(tv, depth) {
    if (tv?.$type !== "app.bsky.feed.defs#threadViewPost") return;
    const n = addPost(tv.post, "thread");
    if (n.nQuotes > 0) push("quotes", n.uri);
    // The AppView stops about 10 levels down and leaves `replies` out there: fetch that branch again.
    if (!("replies" in tv) && n.nReplies > 0 && depth > 0) { stats.cut++; push("thread", n.uri); }
    for (const r of tv.replies ?? []) walk(r, depth + 1);
  }
  async function run(job) {
    if (job.kind === "thread") {
      const r = await call("app.bsky.feed.getPostThread", { uri: job.u, depth: 1000, parentHeight: 0 });
      walk(r.thread, 0);
      // a conversation's first post: ask the backlink index for everything under it
      if (backlinks && r.thread?.post && !r.thread.post.record?.reply && job.u === r.thread.post.uri && r.thread.post.replyCount > 0) push("links", job.u);
    } else if (job.kind === "links") {
      stats.linkPages++;
      let r;
      try { r = await call("links", { target: job.u, cursor: job.cursor }, backlinks); }
      catch (e) { stats.linksFailed++; throw e; }
      const missing = (r.uris ?? []).filter((u) => !byUri.has(u));
      for (let i = 0; i < missing.length; i += 25) push("posts", missing.slice(i, i + 25).join(" "));
      if (r.cursor && r.uris?.length) push("links", job.u, r.cursor);
    } else if (job.kind === "posts") {
      const uris = job.u.split(" ").filter((u) => !byUri.has(u));
      if (!uris.length) return;
      const r = await call("app.bsky.feed.getPosts", { uris });
      for (const p of r.posts ?? []) {
        if (byUri.has(p.uri)) continue;
        const n = addPost(p, "links");
        stats.fromLinks++;
        if (n.nQuotes > 0) push("quotes", n.uri);
      }
    } else {
      stats.quotePages++;
      const r = await call("app.bsky.feed.getQuotes", { uri: job.u, limit: 100, cursor: job.cursor });
      for (const p of r.posts ?? []) {
        const n = addPost(p, "quote");
        if (n.nReplies > 0) push("thread", n.uri);
        if (n.nQuotes > 0) push("quotes", n.uri);
      }
      if (r.cursor && r.posts?.length) push("quotes", job.u, r.cursor);
    }
  }
  push("thread", rootUri);
  pump();
  await finished;
  if (!byUri.has(rootUri)) throw new Error("The thread did not load from the public Bluesky API.");
  return { root: rootUri, nodes: link(byUri, rootUri), stats };
}

// Turns the crawled posts into an array with parent links: a post hangs under the post it replies to when
// that post is in the map, else under the post it quotes. Its conversation is the nearest quote post (or
// the root) above it. Posts that reach neither (rare: a reply to a post the API would not return) are dropped.
export function link(byUri, rootUri) {
  const all = [...byUri.values()];
  const kept = new Map();
  const parentOf = (n) => (n.uri === rootUri ? null : n.replyTo && byUri.has(n.replyTo) ? [n.replyTo, "reply"] : n.quoted && byUri.has(n.quoted) ? [n.quoted, "quote"] : undefined);
  // keep only posts whose chain reaches the root
  const reaches = new Map([[rootUri, true]]);
  function ok(n, depth = 0) {
    if (reaches.has(n.uri)) return reaches.get(n.uri);
    if (depth > 5000) return false;
    reaches.set(n.uri, false);                     // breaks a cycle, should the data ever hold one
    const pu = parentOf(n);
    const r = !!pu && ok(byUri.get(pu[0]), depth + 1);
    reaches.set(n.uri, r);
    return r;
  }
  const list = all.filter((n) => ok(n)).sort((a, b) => (a.uri === rootUri ? -1 : b.uri === rootUri ? 1 : a.t - b.t));
  list.forEach((n, i) => { n.i = i; kept.set(n.uri, n); });
  for (const n of list) {
    const pu = parentOf(n);
    n.parent = pu ? kept.get(pu[0]).i : -1;
    n.via = pu ? pu[1] : "root";
    n.quotedI = n.quoted && kept.has(n.quoted) ? kept.get(n.quoted).i : -1;
  }
  // Not in one pass by time: a client can stamp a reply earlier than its parent.
  const convOf = (n) => n.conv ??= n.via === "reply" ? convOf(list[n.parent]) : n.i;
  for (const n of list) { delete n.conv; }
  for (const n of list) convOf(n);
  return list;
}

// ---------- layout ----------
// Each conversation is a disc: its first post in the middle and the rest on a sunflower spiral in time
// order, so later posts sit farther out. The original thread's disc is in the middle; every other disc is
// placed as close as it fits to the disc holding the post it quotes, in time order, so the debate grows
// outward as it went. Units are arbitrary; the page scales them to the screen.
const SPACING = 2.6, GOLDEN = Math.PI * (3 - Math.sqrt(5)), GAP = 2.5;
export const dotR = (likes) => 1.1 + 0.42 * Math.log2(1 + likes);

export function layout(nodes) {
  const convs = new Map();
  for (const n of nodes) { if (!convs.has(n.conv)) convs.set(n.conv, { hub: n.conv, members: [] }); convs.get(n.conv).members.push(n.i); }
  const list = [...convs.values()];
  for (const c of list) {
    c.members.sort((a, b) => nodes[a].t - nodes[b].t || a - b);
    c.members.splice(c.members.indexOf(c.hub), 1); c.members.unshift(c.hub);
    c.n = c.members.length;
    c.R = SPACING * Math.sqrt(c.n) + dotR(nodes[c.hub].likes) + 1;
    c.t = nodes[c.hub].t;
    c.people = new Set(c.members.map((i) => nodes[i].did)).size;
    c.home = nodes[c.hub].quotedI >= 0 ? nodes[nodes[c.hub].quotedI].conv : -1;
  }
  list.sort((a, b) => (a.home < 0 ? -1 : b.home < 0 ? 1 : a.t - b.t));

  // a coarse grid of placed discs, for overlap tests
  const CELL = 24, grid = new Map(), placed = [];
  const cells = (x, y, r, f) => { for (let gx = Math.floor((x - r) / CELL); gx <= Math.floor((x + r) / CELL); gx++) for (let gy = Math.floor((y - r) / CELL); gy <= Math.floor((y + r) / CELL); gy++) f(gx + "," + gy); };
  const free = (x, y, r) => {
    let ok = true;
    cells(x, y, r + GAP, (k) => { if (!ok) return; for (const d of grid.get(k) ?? []) if (Math.hypot(d.x - x, d.y - y) < d.R + r + GAP) { ok = false; return; } });
    return ok;
  };
  const put = (c, x, y) => { c.x = x; c.y = y; placed.push(c); cells(x, y, c.R, (k) => { if (!grid.has(k)) grid.set(k, []); grid.get(k).push(c); }); };
  const byHub = new Map(list.map((c) => [c.hub, c]));
  for (const c of list) {
    const home = byHub.get(c.home);
    if (!home || !placed.includes(home)) {
      if (!placed.length) { put(c, 0, 0); continue; }
    }
    const h = home && home.x !== undefined ? home : list[0];
    const a0 = hash(nodes[c.hub].uri) * 2 * Math.PI;
    let done = false;
    for (let d = h.R + c.R + GAP; !done; d += Math.max(1.5, c.R * 0.6)) {
      const steps = Math.max(12, Math.min(1440, Math.ceil((2 * Math.PI * d) / Math.max(2, c.R))));
      for (let k = 0; k < steps && !done; k++) {
        const a = a0 + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * (2 * Math.PI / steps);
        const x = h.x + d * Math.cos(a), y = h.y + d * Math.sin(a);
        if (free(x, y, c.R)) { put(c, x, y); done = true; }
      }
    }
  }
  // the dots: a sunflower spiral in each disc
  for (const c of list) {
    c.members.forEach((i, k) => {
      const n = nodes[i], r = k ? SPACING * Math.sqrt(k + 0.5) : 0, a = k * GOLDEN;
      n.x = c.x + r * Math.cos(a); n.y = c.y + r * Math.sin(a); n.r = dotR(n.likes);
    });
  }
  list.sort((a, b) => b.n - a.n || a.t - b.t);
  return list;   // conversations, largest first: { hub, members, n, people, R, x, y, t, home }
}

// a stable number in [0, 1) from a string
function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967296; }

// A Bluesky post link (or an at:// URI) as { handle, rkey } or { uri }.
export function parsePostRef(s) {
  s = (s ?? "").trim();
  const at = s.match(/^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/?#\s]+)$/);
  if (at) return { actor: decodeURIComponent(at[1]), rkey: at[2] };
  const m = s.match(/^https?:\/\/(?:www\.)?bsky\.app\/profile\/([^/]+)\/post\/([^/?#\s]+)/);
  return m ? { actor: decodeURIComponent(m[1]), rkey: m[2] } : null;
}

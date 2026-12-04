# PQC Inspector

A Chrome extension that checks whether the servers a page uses negotiate post-quantum TLS (PQC, post-quantum
cryptography), and blocks the ones you choose. Open its popup on any page to see each server the page loaded from, marked post-quantum or not. From there you
can put a site on the block list, or block the non-post-quantum requests a site makes. Optionally it checks every server
the sites you visit use and adds the ones that fail to the block list by itself, the way EFF's Privacy Badger learns which trackers
to block.

"Post-quantum" here means the TLS key exchange used ML-KEM, which Chrome offers as `X25519MLKEM768`, a hybrid of the
classical X25519 exchange and ML-KEM. A connection that used any other group, such as plain `X25519`, is called
classical below; plain HTTP fails as well. A stricter setting also requires an ML-DSA certificate. No public certificate
authority issues those yet, so that setting fails nearly every site.

## Install

It needs Chrome 125 or later. Download `pqc-inspector-v<version>.zip` from the
[releases](https://github.com/oaustegard/browser-extensions/releases) and unzip it, or clone the repository.

1. Open `chrome://extensions` and turn on Developer mode.
2. Click "Load unpacked" and choose the unzipped folder, or `browser-extensions/pqc-inspector` in a clone.
3. Pin PQC Inspector from the puzzle-piece menu so its button stays in the toolbar.

The extension can see every request's address, and it stores its settings, lists and check results in the browser.

## Using it

- **Checking.** Opening the popup checks the current page's servers that have no recent result, and lists them all
  (on by default; "Check this page's servers when I open this popup" turns it off). A
  result is kept for seven days; "Check again" redoes them. The badge on the button shows `PQC` in green or `no` in red
  for the page's own server once it has been checked.
- **Block this site.** Puts the page's hostname on the block list and reloads. Pages from a blocked hostname are replaced
  by a block page before the request is sent, and anything other sites load from it is blocked.
- **Block non-PQC requests on this site.** On pages of this site, requests to servers whose last check failed are
  blocked. Servers that have not been checked are not blocked, so check the page first.
- **Allow non-PQC requests on this site.** Puts the site on the allowed list: nothing its pages load is blocked, servers
  on the block list included, and those servers stay blocked on other sites. "Stop allowing this site" takes it off
  again.
- **Blocked servers seen on this site** lists the block-list entries this site's pages used or tried to use, each with
  an Unblock button that removes the server from the block list, marks it allowed and reloads the page. Every entry on
  the block list records the sites it was seen on. The complete lists (blocked, blocking non-PQC requests, allowed) are
  folded under "All sites and servers".
- **Unblock this site and reload**, on the block page or in the popup, removes the site from the block list and marks
  it allowed: nothing its pages load is blocked, and automatic blocking leaves it alone.
- **Automatic checking and blocking** are off by default. With "Check every server the sites I visit use" on, each new
  server is checked two seconds after it first appears. With "Add servers whose check fails to the block list" on,
  a failed check puts that server's hostname on the block list, whether it served the page or an image on it.

Localhost and private network addresses are left out of automatic blocking and of blocking non-PQC requests unless
"Never block localhost…" is turned off; "Block this site" still blocks them. The block list and the allowed list match exact hostnames: blocking `example.com` does not block `www.example.com`.
Blocking non-PQC requests on `example.com` also covers pages on its subdomains.

## How a check works

Chrome's extension APIs do not report which key exchange a connection used, so a check uses `chrome.debugger`. The
service worker attaches the debugger to itself, sends a `HEAD` request without cookies to each server, and reads
`securityDetails.keyExchangeGroup` from the DevTools protocol's `Network.responseReceived` event. The debugger detaches
a second after the last check. While it is attached, Chrome shows "PQC Inspector started debugging this browser" under
the toolbar; with automatic checking on, the bar appears briefly whenever a new server is checked.

Watching which servers a page uses (`webRequest`) and blocking (`declarativeNetRequest` rules) need no debugger, so
browsing with the popup closed and automatic checking off shows no bar.

## Limits

- **A check probes the server, not the page's own connection.** A server that negotiates differently for different
  clients could pass the check and still use a classical group with the page.
- **Blocking non-PQC requests on a site** looks at the page or embedded frame that makes each request. A frame from
  another site, such as an embedded video, makes its requests as that other site, so they are not covered.
- **Automatic checking sends one request per new server**, without cookies, which those servers can see.

## Files

| path | what |
|---|---|
| `manifest.json` | Manifest V3; permissions `debugger`, `declarativeNetRequest`, `storage`, `tabs`, `webRequest` |
| `background.js` | recording each tab's servers, checks, automatic blocking, the block rules, messages |
| `lib/policy.js` | verdict rules: ML-KEM group names, TLS signature codepoints, site and origin keys |
| `popup.html`, `popup.js` | the page's servers and their results, block and unblock, the blocked servers seen on this site, settings, the full lists |
| `blocked.html`, `blocked.js` | block page with the last check and "Unblock this site and reload" |
| `test/policy.test.mjs` | unit tests for `policy.js` |
| `test/e2e.mjs` | runs the extension in Chromium against local HTTPS servers pinned to `X25519MLKEM768` or `X25519` |

## Tests

```bash
node --test test/policy.test.mjs
node test/e2e.mjs
```

The end-to-end test needs Playwright's Chromium, `openssl` on the path, and a Node build linked against OpenSSL 3.5 or
later, which `X25519MLKEM768` requires. It covers browsing without checks, the popup's check and listing, the debugger
detaching afterwards, blocking a site's non-PQC requests, blocking and unblocking a site, and automatic checking and
blocking. It passed all 20 checks on 2026-12-03. It has not yet been run in desktop Chrome against real sites.

## Related extensions

"Are We Post-Quantum Yet?" and "PQC Checker" show whether the current page's key exchange is post-quantum, in Chrome and
Firefox, and PQSpy does the same in Firefox. None of them blocks anything.

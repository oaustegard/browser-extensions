# PQ Guard

A Chrome extension that blocks traffic to servers that do not negotiate post-quantum TLS. A page from such a server is
replaced by a block page with an "Allow this site and reload" button. The exception is stored under the hostname of the
tab's top-level address, and while it stands, nothing that site's pages load is blocked. By default it also replaces
Chrome's New Tab page with its own, so that addresses typed in a new tab are checked too (see Install).

"Post-quantum" here means the TLS key exchange used ML-KEM, which Chrome offers as `X25519MLKEM768`, a hybrid of the
classical X25519 exchange and ML-KEM. A connection that used any other group, such as plain `X25519`, is called
classical below; plain HTTP fails the check as well. The popup has a stricter setting that also requires an ML-DSA
certificate. No public certificate authority issues those yet, so that setting blocks nearly every site and exists for
testing.

## How it works

Chrome's extension APIs do not report a connection's key-exchange group, so the extension uses `chrome.debugger`,
which speaks the DevTools protocol:

1. Every tab is attached, and its requests are paused before they are sent (`Fetch.enable` at the Request stage).
   Cross-site iframes and workers are separate debugging targets and are attached as they appear.
2. Each request's origin (scheme, host and port) gets a verdict. Plain HTTP fails at once. For HTTPS, a cached verdict
   is used if it is less than six hours old. Otherwise the service worker probes the origin with a `HEAD` request sent
   without cookies. The worker is attached to itself through `chrome.debugger`, so the probe's
   `Network.responseReceived` event carries `securityDetails.keyExchangeGroup`.
3. A top-level page from a non-PQ origin is answered with a redirect to `blocked.html`, so the server never receives
   the request or the site's cookies. Images, scripts, frames and other requests a page makes to a non-PQ origin fail
   with `BlockedByClient`; a popup setting, on by default, controls this.

A separate probe is needed because Chrome reports a connection's TLS details only with its response. By then the real
request, with its cookies, has already reached the server, so the cookie-less probe decides before that request leaves.

## Install

It needs Chrome 125 or later. Download `pq-guard-v<version>.zip` from the
[releases](https://github.com/oaustegard/browser-extensions/releases) and unzip it, or clone the repository and use
its `pq-guard/` folder. The extension has access to every site and to Chrome's debugger: it reads every request's
address and the TLS details of every connection, and stores the verdicts, your exceptions, its settings and a log of its last 300 checks and blocks with their addresses, all in the
browser. The verdicts and the log are cleared when Chrome closes.

1. Open `chrome://extensions` and turn on Developer mode.
2. Click "Load unpacked" and choose the unzipped folder, or `browser-extensions/pq-guard` in a clone.
3. Pin PQ Guard from the puzzle-piece menu so its button stays in the toolbar.

Once it is loaded, Chrome shows "PQ Guard started debugging this browser" under the toolbar for as long as the extension
is attached to any tab. That bar is how Chrome flags `chrome.debugger`, and an extension cannot hide it. Starting Chrome
with `--silent-debugger-extension-api` removes it, for every extension that uses the debugger, not only this one.
Clicking the bar's Cancel turns protection off until it is switched back on in the popup.

The button's badge shows `PQ` in green when the tab's site passed, a red count of blocked requests when something
was blocked, `allow` when the site has an exception, and `off` when protection is off. The popup shows the current
site's verdict and the allow or re-block button, the settings, and the list of allowed sites.

Exceptions match the exact hostname: allowing `example.com` does not allow `www.example.com`.

PQ Guard replaces Chrome's New Tab page with its own, a search box on a blank page, because Chrome does not let
extensions watch its own New Tab page (see Limits). Chrome asks once whether to keep the change. To get Chrome's page
back, turn off "Use PQ Guard's New Tab page" in the popup.

## Limits

- **Tabs on Chrome's own pages leak their first request.** The extension cannot attach to `chrome://` pages, such as
  Settings, History, or Chrome's New Tab page when PQ Guard's is turned off. An address opened from one of those tabs is
  sent, with any cookies for the site, before interception starts. The page is still blocked: the tab is sent to the
  block page once the page commits, and the block page says the server received the request. Addresses opened from a
  web page, from PQ Guard's New Tab page or from the address bar of either are held before sending.
- **PQ Guard's New Tab page shows its own address.** Chrome reports any extension's New Tab page as `chrome://newtab/`,
  which the debugger cannot attach to either, so the override immediately replaces itself with a second page of the
  extension, `start.html`. The address
  bar therefore shows a `chrome-extension://` address instead of staying empty, and the cursor starts in the page's
  search box rather than in the address bar.
- **The first request to a new origin waits for one probe**, about one TLS handshake. Later requests use the cache.
- **The verdict is per origin, from the probe's connection.** A server that negotiates differently for different
  clients could pass the probe and still use a classical group with the tab. Requests are not re-checked against
  their own connection.
- **Checks that fail let the request through.** If the probe gets no response within eight seconds (the server is down,
  for instance), the request goes ahead, the popup counts it as unverified, and the browser shows whatever error the
  server produces.
- **`localhost` and private-network addresses are exempt** by default; the popup can turn that off.

## Files

| path | what |
|---|---|
| `manifest.json` | Manifest V3; permissions `debugger`, `storage`, `tabs`, `webNavigation`, `search`; New Tab override |
| `background.js` | attaching, interception, probing, the verdict cache, settings and messages |
| `lib/policy.js` | verdict rules: ML-KEM group names, TLS signature codepoints, site and origin keys |
| `blocked.html`, `blocked.js` | block page with the reason, group, signature and "Allow this site and reload" |
| `newtab.html`, `newtab.js` | the New Tab override: forwards to `start.html`, or to Chrome's New Tab page when the option is off |
| `start.html`, `start.js` | PQ Guard's New Tab page: a search box that opens addresses or searches with the default engine |
| `popup.html`, `popup.js` | current site's verdict, allow or re-block, settings, allowed sites, "Copy diagnostic log" |
| `test/policy.test.mjs` | unit tests for `policy.js` |
| `test/e2e.mjs` | loads the extension into Chromium against three local HTTPS servers pinned to `X25519MLKEM768` or `X25519` |

## Tests

```bash
node --test test/policy.test.mjs
node test/e2e.mjs
```

The end-to-end test needs Playwright's Chromium, `openssl` on the path, and a Node build linked against OpenSSL 3.5 or
later, which `X25519MLKEM768` requires. It runs the extension against three local servers and covers blocking pages,
images, frames and images inside cross-site frames; allowing and re-blocking a site; the cookie-less probe; the
certificate setting; and the New Tab page. It passed all 23 checks on 2026-12-03. It has not yet been run in desktop
Chrome against real sites.

## Related extensions

"Are We Post-Quantum Yet?" and "PQC Checker" show whether the current page's key exchange is post-quantum, in Chrome and
Firefox, and PQSpy does the same in Firefox. None of them blocks anything.

/* global chrome, PQPolicy */
// The block page is reached by a declarativeNetRequest redirect that appends the blocked
// address unencoded after "?url=".
const marker = "?url=";
const url = location.href.slice(location.href.indexOf(marker) + marker.length);
const site = PQPolicy.siteKey(url) || "This site";
document.getElementById("site").textContent = site;
document.getElementById("url").textContent = url;
document.title = `Blocked: ${site} (PQC Inspector)`;

chrome.runtime.sendMessage({ type: "verdict", url }).then((v) => {
  if (!v) {
    document.getElementById("why").textContent = "It has not been checked.";
    return;
  }
  document.getElementById("reason").textContent = v.reason;
  document.getElementById("group").textContent = v.group || "—";
  if (v.pq) document.getElementById("why").textContent = "Its last check found a post-quantum connection, so you may want to unblock it.";
});

document.getElementById("unblock").addEventListener("click", () =>
  chrome.runtime.sendMessage({ type: "unblock", host: site, url, reload: true })
);
document.getElementById("back").addEventListener("click", () => history.back());

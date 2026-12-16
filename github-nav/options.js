const defaults = { autoNavigate: false, openIn: "current" };
chrome.storage.sync.get(defaults).then((s) => {
  autoNavigate.checked = s.autoNavigate; openIn.value = s.openIn;
});
autoNavigate.onchange = () => chrome.storage.sync.set({ autoNavigate: autoNavigate.checked });
openIn.onchange = () => chrome.storage.sync.set({ openIn: openIn.value });
sc.onclick = (e) => { e.preventDefault(); chrome.tabs.create({ url: "chrome://extensions/shortcuts" }); };

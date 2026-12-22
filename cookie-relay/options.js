const out = document.getElementById("out");
chrome.storage.local.get("token").then(({ token }) => {
  if (token) document.getElementById("tok").value = token;
});
document.getElementById("save").addEventListener("click", async () => {
  const t = document.getElementById("tok").value.trim();
  await chrome.storage.local.set({ token: t });
  out.textContent = t ? "token saved" : "token cleared";
});
document.getElementById("now").addEventListener("click", () => {
  out.textContent = "exporting...";
  chrome.runtime.sendMessage({ relay: true }, (res) => {
    out.textContent = res && res.ok ? "ok - " + res.rows + " rows on the shelf" : "failed: " + (res ? res.why : "no answer");
  });
});
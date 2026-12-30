const find = (id) => document.getElementById(id);

async function show() {
  const { code, away } = await window.hugsper.connect();
  find("ready").hidden = !code;
  find("waiting").hidden = Boolean(code);
  if (code) find("code").src = code;
  find("copy").textContent = "Copy Link";
  find("note").textContent = away
    ? "Share this link only with your person. It opens your server to whoever has it."
    : "The tunnel is not ready, so for now this works only on your home network.";
}

find("copy").addEventListener("click", async () => {
  await window.hugsper.copy();
  find("copy").textContent = "Copied";
});
window.hugsper.onChange(show);
show();

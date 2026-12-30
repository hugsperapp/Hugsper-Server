const find = (id) => document.getElementById(id);
/** Text only, never HTML: a report is what a stranger wrote. */
const element = (name, text, kind) => {
  const made = document.createElement(name);
  if (text !== undefined) made.textContent = text;
  if (kind) made.className = kind;
  return made;
};

/** What was new when the window opened stays marked while it is open. */
const fresh = new Set();

async function showReports() {
  const reports = await window.hugsper.reports();
  find("ready").hidden = !reports;
  find("waiting").hidden = Boolean(reports);
  if (!reports) return;
  for (const report of reports) if (report.isNew) fresh.add(report.id);
  find("reports").replaceChildren(...(reports.length ? reports.map((report) => {
    const card = element("article");
    const when = element("small", new Date(report.at).toLocaleString());
    if (fresh.has(report.id)) when.prepend(element("b", "New · ", "new"));
    card.append(when, element("p", report.reason), element("small", `From account ${report.from}`), element("small", `About account ${report.about}`));
    return card;
  }) : [element("p", "Nobody has reported anything.")]));
  const unseen = reports.filter((report) => report.isNew).map((report) => report.id);
  if (unseen.length && document.visibilityState === "visible") await window.hugsper.seen(unseen);
}

const when = (at) => new Date(at).toLocaleString();
const bytes = (count) => (count >= 1e9 ? `${(count / 1e9).toFixed(1)} GB` : `${Math.max(0.1, count / 1e6).toFixed(1)} MB`);

/** One tile: what it is, how it stands, and a word more if needed. */
function tile(title, value, more, bad) {
  const box = element("div");
  const text = element("dd", value, bad ? "bad" : undefined);
  if (more) text.append(element("small", more));
  box.append(element("dt", title), text);
  return box;
}

const address = (title, found, none) => (found ? tile(title, found.ok ? "Reachable" : "Not reachable", found.address, !found.ok) : tile(title, none));

async function showState() {
  const state = await window.hugsper.dashboard();
  if (!state) return;
  const { push, backup } = state;
  find("state").replaceChildren(
    tile("Running since", when(state.startedAt), `Version ${state.version}`),
    address("At home", state.home, "No home network found"),
    address("From anywhere", state.away, "No public address"),
    tile("Push notifications", push.key ? "Set up" : "No key from Apple", push.last ? `Last one taken by Apple: ${when(push.last)}` : "None sent yet", !push.key),
    tile("Last backup", backup.success ? when(backup.success) : "None yet", backup.error ? `The last try failed: ${backup.error}` : "", Boolean(backup.error)),
    tile("Free disk space", bytes(state.free), "", state.free < 5e9),
    tile("Size of the data", bytes(state.size)),
    tile("People", String(state.people)),
    tile("Rooms", String(state.rooms)),
    tile("Connected devices", String(push.connected)),
  );
  find("errors").replaceChildren(...(state.errors.length ? state.errors.map((error) => {
    const card = element("article");
    card.append(element("small", when(error.at)), element("p", error.text));
    return card;
  }) : [element("p", "None since the server started.")]));
}

function show() {
  if (document.visibilityState !== "visible") return;
  void showReports();
  void showState();
}

window.hugsper.onChange(showReports);
document.addEventListener("visibilitychange", show);
setInterval(show, 15_000);
void showReports();
void showState();

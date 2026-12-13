(function () {
  const input = document.getElementById("serialLookupInput");
  const btn = document.getElementById("serialLookupBtn");
  const out = document.getElementById("serialLookupResults");
  if (!input || !btn || !out) return;

  async function runLookup() {
    const q = (input.value || "").trim();
    if (!q) { out.innerHTML = ""; return; }
    out.innerHTML = '<div class="list-group-item text-muted">Searching...</div>';
    try {
      const resp = await fetch("/api/inventory/serial-lookup?q=" + encodeURIComponent(q), { headers: { Accept: "application/json" } });
      const data = await resp.json();
      const rows = data.results || [];
      if (!rows.length) {
        out.innerHTML = '<div class="list-group-item text-muted">No matching serial found.</div>';
        return;
      }
      out.innerHTML = rows.map(r =>
        `<a href="/inventory/serials/${r.id}" class="list-group-item list-group-item-action d-flex justify-content-between align-items-center">` +
        `<div><strong>${r.serial_number}</strong><div class="text-muted">${r.product} • ${r.warehouse}</div></div>` +
        `<span class="badge text-bg-light border">${r.status}</span></a>`
      ).join("");
    } catch (err) {
      out.innerHTML = '<div class="list-group-item text-danger">Lookup failed.</div>';
    }
  }

  btn.addEventListener("click", runLookup);
  input.addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); runLookup(); }
  });
})();

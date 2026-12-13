document.addEventListener("DOMContentLoaded", () => {
  // Quotation product autofill
  const prodSelect = document.getElementById("quote-product-select");
  if (prodSelect) {
    prodSelect.addEventListener("change", () => {
      const opt = prodSelect.options[prodSelect.selectedIndex];
      if (!opt || !opt.value) return;
      const setVal = (id, attr) => {
        const el = document.getElementById(id);
        if (el && opt.dataset[attr] !== undefined) el.value = opt.dataset[attr];
      };
      setVal("quote-item-name", "name");
      setVal("quote-item-hsn", "hsn");
      setVal("quote-item-unit", "unit");
      setVal("quote-item-price", "price");
      setVal("quote-item-gst", "gst");
    });
  }

  // Public proposal customer response submission
  const respForm = document.getElementById("public-proposal-response-form");
  if (respForm) {
    respForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const statusBox = document.getElementById("public-response-status");
      const token = respForm.dataset.token;
      const payload = {
        responseType: respForm.querySelector("[name=responseType]").value,
        responderName: respForm.querySelector("[name=responderName]").value,
        responderComment: respForm.querySelector("[name=responderComment]").value,
      };
      try {
        const res = await fetch(`/api/public/proposals/${encodeURIComponent(token)}/respond/`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) {
          statusBox.innerHTML = `<div class="alert alert-error">${data.error || "Could not submit response."}</div>`;
          return;
        }
        statusBox.innerHTML = `<div class="alert alert-success">Thank you! Your response (${data.responseType}) was recorded.</div>`;
        setTimeout(() => window.location.reload(), 900);
      } catch {
        statusBox.innerHTML = `<div class="alert alert-error">Network error. Please retry.</div>`;
      }
    });
  }
});

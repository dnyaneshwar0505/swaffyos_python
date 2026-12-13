document.addEventListener("DOMContentLoaded", () => {
  if (typeof Chart === "undefined") return;
  const dataEl = document.getElementById("dashboard-chart-data");
  if (!dataEl) return;

  const payload = JSON.parse(dataEl.textContent || "{}");
  const leadCanvas = document.getElementById("leadStatusChart");
  if (leadCanvas && payload.leadLabels && payload.leadLabels.length) {
    new Chart(leadCanvas, {
      type: "bar",
      data: {
        labels: payload.leadLabels,
        datasets: [{ label: "Leads", data: payload.leadCounts, backgroundColor: "#0f766e", borderRadius: 6 }],
      },
      options: { responsive: true, plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true, ticks: { precision: 0 } } } },
    });
  }

  const quoteCanvas = document.getElementById("quotationStatusChart");
  if (quoteCanvas && payload.quoteLabels && payload.quoteLabels.length) {
    new Chart(quoteCanvas, {
      type: "doughnut",
      data: {
        labels: payload.quoteLabels,
        datasets: [{ data: payload.quoteCounts, backgroundColor: ["#64748b", "#f59e0b", "#0ea5e9", "#0f766e", "#16a34a", "#dc2626"] }],
      },
      options: { responsive: true, plugins: { legend: { position: "bottom" } } },
    });
  }
});

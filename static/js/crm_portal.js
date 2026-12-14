/* SwaffyOS Sales & CRM Portal Interactions */
(() => {
  // Segmented panel tab switcher (e.g. Sales Orders / Returns / Comms, Follow-Up buckets)
  document.addEventListener("click", (evt) => {
    const tabBtn = evt.target.closest("[data-crm-tab]");
    if (!tabBtn) return;
    const groupName = tabBtn.getAttribute("data-crm-tab-group") || "default";
    const targetKey = tabBtn.getAttribute("data-crm-tab");

    document.querySelectorAll(`[data-crm-tab][data-crm-tab-group="${groupName}"]`).forEach((btn) => {
      btn.classList.toggle("active", btn === tabBtn);
    });

    document.querySelectorAll(`[data-crm-pane][data-crm-tab-group="${groupName}"]`).forEach((pane) => {
      const paneKey = pane.getAttribute("data-crm-pane");
      const show = targetKey === "all" || paneKey === targetKey;
      pane.classList.toggle("d-none", !show);
    });
  });

  // Quick fill Edit Campaign drawer from row dataset
  document.addEventListener("click", (evt) => {
    const btn = evt.target.closest("[data-campaign-edit]");
    if (!btn) return;
    let payload = {};
    try {
      payload = JSON.parse(btn.getAttribute("data-campaign-edit") || "{}");
    } catch {
      return;
    }
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.value = val ?? "";
    };
    setVal("ecCampId", payload.id);
    setVal("ecName", payload.name);
    setVal("ecChannel", payload.channel);
    setVal("ecStatus", payload.status);
    setVal("ecBudget", payload.budget_inr);
    setVal("ecSpend", payload.spend_inr);
    setVal("ecUtmSource", payload.utm_source);
    setVal("ecUtmMedium", payload.utm_medium);
    setVal("ecUtmCampaign", payload.utm_campaign);
    setVal("ecNotes", payload.notes);
    const titleEl = document.getElementById("ecDrawerTitle");
    if (titleEl) titleEl.textContent = payload.name ? `Edit Campaign — ${payload.name}` : "Edit Campaign";
    if (window.AdminDrawer) window.AdminDrawer.open("editCampaignDrawer");
  });

  // Quick fill Edit Survey drawer from row dataset
  document.addEventListener("click", (evt) => {
    const btn = evt.target.closest("[data-survey-edit]");
    if (!btn) return;
    let payload = {};
    try {
      payload = JSON.parse(btn.getAttribute("data-survey-edit") || "{}");
    } catch {
      return;
    }
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.value = val ?? "";
    };
    setVal("esSurveyId", payload.id);
    setVal("esStatus", payload.status);
    setVal("esSurveyorId", payload.surveyor_id);
    setVal("esRoofType", payload.roof_type);
    setVal("esShading", payload.shading_assessment);
    setVal("esConnType", payload.connection_type);
    setVal("esRecKw", payload.recommended_capacity_kw);
    setVal("esArea", payload.shadow_free_area_sqft);
    setVal("esLoad", payload.sanctioned_load_kw);
    setVal("esDiscom", payload.discom_name);
    setVal("esConsumerNo", payload.consumer_number);
    setVal("esNotes", payload.notes);
    const titleEl = document.getElementById("esDrawerTitle");
    if (titleEl) titleEl.textContent = payload.customer_name ? `Update Survey — ${payload.customer_name}` : "Update Site Survey";
    if (window.AdminDrawer) window.AdminDrawer.open("editSurveyDrawer");
  });

  // Quick fill Add Survey Attachment drawer
  document.addEventListener("click", (evt) => {
    const btn = evt.target.closest("[data-survey-attach]");
    if (!btn) return;
    const sid = btn.getAttribute("data-survey-attach") || "";
    const cname = btn.getAttribute("data-survey-customer") || "";
    const el = document.getElementById("attSurveyId");
    if (el) el.value = sid;
    const titleEl = document.getElementById("attDrawerTitle");
    if (titleEl) titleEl.textContent = cname ? `Add Attachment — ${cname}` : "Add Survey Attachment";
    if (window.AdminDrawer) window.AdminDrawer.open("surveyAttachmentDrawer");
  });
})();

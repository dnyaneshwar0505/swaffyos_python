"""Shared domain enums, labels, and navigation definitions."""
from __future__ import annotations

BUSINESS_TYPES = ("residential", "commercial", "both")
MEMBERSHIP_STATUSES = ("active", "invited", "suspended")
COMPANY_ROLES = (
    "owner",
    "company_admin",
    "sales_manager",
    "sales_executive",
    "surveyor",
    "project_manager",
    "warehouse_manager",
    "operations",
    "finance",
    "service",
)

BUSINESS_TYPE_OPTIONS = (
    ("residential", "Residential Solar"),
    ("commercial", "Commercial & Industrial Solar"),
    ("both", "Both (Residential & C&I)"),
)

LEAD_CUSTOMER_TYPES = (
    ("homeowner", "Homeowner"),
    ("housing_society", "Housing Society / RWA"),
    ("business", "Commercial Business"),
    ("industrial", "Industrial / Factory"),
    ("institution", "School / Hospital / Institution"),
    ("other", "Other"),
)
LEAD_REQUIREMENT_TYPES = (("residential", "Residential Solar"), ("commercial", "Commercial & Industrial Solar"))
LEAD_SOURCES = (
    ("website", "Website Inquiry"),
    ("referral", "Customer Referral"),
    ("phone_inquiry", "Phone Inquiry"),
    ("walk_in", "Walk-in"),
    ("social_media", "Social Media"),
    ("advertisement", "Advertisement"),
    ("partner", "Channel Partner"),
    ("manual", "Direct / Manual Entry"),
    ("other", "Other"),
)
LEAD_STATUSES = (
    ("new", "New"),
    ("contacted", "Contacted"),
    ("qualified", "Qualified"),
    ("survey_scheduled", "Survey Scheduled"),
    ("survey_completed", "Survey Completed"),
    ("quoted", "Quoted"),
    ("won", "Won"),
    ("lost", "Lost"),
)
ROOF_OWNERSHIP_CHOICES = (("owned", "Owned Roof"), ("shared", "Shared / Society Roof"), ("rented", "Leased / Rented"))
SURVEY_STATUSES = (
    ("scheduled", "Scheduled"),
    ("in_progress", "In Progress"),
    ("completed", "Completed"),
    ("approved", "Approved"),
    ("cancelled", "Cancelled"),
)
ROOF_TYPES = (
    ("rcc_flat", "RCC Flat Roof"),
    ("tin_shed", "Tin / Metal Shed"),
    ("sloped_tile", "Sloped / Tile Roof"),
    ("ground_mount", "Ground Mount"),
    ("carport", "Carport Structure"),
    ("other", "Other"),
)
SHADING_OPTIONS = (
    ("none", "No Significant Shading"),
    ("partial", "Partial / Time-of-Day Shading"),
    ("heavy", "Heavy Shading"),
    ("unknown", "Needs Further Assessment"),
)
CONNECTION_TYPES = (
    ("single_phase", "Single Phase (LT)"),
    ("three_phase", "Three Phase (LT)"),
    ("lt_commercial", "LT Commercial"),
    ("ht_industrial", "HT Industrial"),
    ("off_grid", "Off-Grid / Backup"),
    ("unknown", "Not Verified Yet"),
)
ATTACHMENT_KINDS = (
    ("site_photo", "Site / Roof Photograph"),
    ("electricity_bill", "Electricity Bill"),
    ("roof_layout", "Roof Layout / Sketch"),
    ("document", "Technical Document"),
    ("other", "Other"),
)

PRODUCT_CATEGORIES = (
    ("solar_panel", "Solar Panels"),
    ("on_grid_inverter", "On-Grid Inverters"),
    ("hybrid_inverter", "Hybrid Inverters"),
    ("off_grid_inverter", "Off-Grid Inverters"),
    ("battery", "Batteries & Storage"),
    ("mounting_structure", "Mounting Structures"),
    ("dc_cable", "DC Cables"),
    ("ac_cable", "AC Cables"),
    ("dcdb", "DCDB"),
    ("acdb", "ACDB"),
    ("earthing", "Earthing Equipment"),
    ("lightning_protection", "Lightning Protection"),
    ("connectors", "Connectors & MC4"),
    ("electrical_component", "Electrical Components"),
    ("solar_accessory", "Solar Accessories"),
    ("installation_material", "Installation Materials"),
)
PRODUCT_TYPES = (
    ("equipment", "Core Equipment"),
    ("electrical_component", "Electrical / BOS Component"),
    ("accessory", "Accessory"),
    ("consumable", "Consumable / Material"),
    ("service_package", "Service Package"),
)
PRODUCT_UNITS = (
    ("piece", "Pieces"),
    ("panel", "Panel"),
    ("unit", "Units"),
    ("set", "Sets"),
    ("meter", "Metres"),
    ("kg", "Kilograms"),
    ("box", "Boxes"),
    ("roll", "Rolls"),
    ("coil", "Coil"),
    ("kit", "Kit"),
    ("watt", "Watt (Wp)"),
    ("kw", "Kilowatt (kW)"),
    ("lot", "Lot"),
)
SUPPLIER_CATEGORIES = (
    ("oem_manufacturer", "OEM / Manufacturer"),
    ("distributor", "Authorized Distributor"),
    ("electrical_bos", "Electrical & BOS"),
    ("structure_fabricator", "Mounting Structure Fabricator"),
    ("logistics", "Logistics & Freight"),
    ("other", "Other"),
)
PRODUCT_SEGMENTS = (("residential", "Residential"), ("commercial", "Commercial"), ("both", "Residential & Commercial"))

QUOTATION_STATUSES = (
    ("draft", "Draft"),
    ("in_review", "In Review"),
    ("approved", "Approved"),
    ("sent", "Sent"),
    ("accepted", "Accepted"),
    ("rejected", "Rejected"),
    ("expired", "Expired"),
    ("converted", "Converted to Project"),
)
QUOTATION_TAX_MODES = (("intra_state_cgst_sgst", "Intra-State (CGST + SGST)"), ("inter_state_igst", "Inter-State (IGST)"))
CHARGE_CATEGORIES = (
    ("installation", "Installation"),
    ("transportation", "Transportation"),
    ("civil_work", "Civil Work"),
    ("electrical_work", "Electrical Work"),
    ("additional_materials", "Additional Materials"),
    ("commissioning", "Commissioning"),
    ("net_metering", "Net Metering"),
    ("other", "Other"),
)

PROJECT_STATUSES = (("active", "Active"), ("on_hold", "On Hold"), ("completed", "Completed"), ("cancelled", "Cancelled"))
PROJECT_STAGE_STATUSES = (
    ("pending", "Pending"),
    ("in_progress", "In Progress"),
    ("blocked", "Blocked"),
    ("delayed", "Delayed"),
    ("completed", "Completed"),
    ("skipped", "Skipped"),
)
PROJECT_ASSIGNMENT_ROLES = (
    ("project_manager", "Project Manager"),
    ("site_engineer", "Site Engineer"),
    ("coordinator", "Coordinator"),
    ("technician", "Technician"),
    ("observer", "Observer"),
)

WAREHOUSE_TYPES = (("main", "Main Warehouse"), ("site", "Site Store"), ("transit", "Transit"))

CAMPAIGN_CHANNELS = (
    ("google_ads", "Google Ads"),
    ("meta_ads", "Meta / Instagram Ads"),
    ("website", "Website / SEO"),
    ("referral", "Customer Referral"),
    ("partner", "Channel Partner"),
    ("offline_event", "Offline Expo / Camp"),
    ("other", "Other"),
)
CAMPAIGN_STATUSES = (("planned", "Planned"), ("active", "Active"), ("paused", "Paused"), ("completed", "Completed"))
INVOICE_STATUSES = (("draft", "Draft"), ("issued", "Issued"), ("partially_paid", "Partially Paid"), ("paid", "Paid"), ("overdue", "Overdue"), ("void", "Void"))
INVOICE_DOC_TYPES = (
    ("invoice", "Tax Invoice"),
    ("proforma", "Proforma Invoice"),
    ("receipt", "Payment Receipt"),
    ("credit_note", "Credit Note"),
    ("estimate", "Estimate"),
    ("quote", "Quotation"),
)
INVOICE_DOC_PREFIXES = {
    "invoice": "INV",
    "proforma": "PF",
    "receipt": "RCPT",
    "credit_note": "CN",
    "estimate": "EST",
    "quote": "QT",
}
INVOICE_TDS_SECTIONS = (
    ("none", "No TDS", "0"),
    ("194J_10", "194J Professional (10%)", "10"),
    ("194J_2", "194J Technical (2%)", "2"),
    ("194C_1", "194C Individual/HUF (1%)", "1"),
    ("194C_2", "194C Company/Other (2%)", "2"),
)
INVOICE_PAYMENT_TERMS = ("Due on Receipt", "Net 7", "Net 15", "Net 30", "Net 45", "Milestone Linked")
INVOICE_ACCOUNT_TYPES = ("Current", "Savings", "OD / CC")
INVOICE_CLIENT_CATEGORIES = (
    ("direct", "Direct Client"),
    ("reseller", "Reseller / Partner"),
    ("custom", "Custom / Walk-in"),
)
INDIAN_STATE_CODES = (
    ("27-MH", "27 - Maharashtra"),
    ("29-KA", "29 - Karnataka"),
    ("07-DL", "07 - Delhi"),
    ("24-GJ", "24 - Gujarat"),
    ("33-TN", "33 - Tamil Nadu"),
    ("36-TS", "36 - Telangana"),
    ("09-UP", "09 - Uttar Pradesh"),
    ("06-HR", "06 - Haryana"),
    ("08-RJ", "08 - Rajasthan"),
    ("19-WB", "19 - West Bengal"),
    ("23-MP", "23 - Madhya Pradesh"),
    ("32-KL", "32 - Kerala"),
    ("37-AP", "37 - Andhra Pradesh"),
    ("03-PB", "03 - Punjab"),
    ("21-OD", "21 - Odisha"),
    ("10-BR", "10 - Bihar"),
    ("22-CG", "22 - Chhattisgarh"),
    ("18-AS", "18 - Assam"),
    ("20-JH", "20 - Jharkhand"),
    ("05-UK", "05 - Uttarakhand"),
    ("04-CH", "04 - Chandigarh"),
    ("30-GA", "30 - Goa"),
    ("96-EX", "96 - Foreign / LUT Export"),
)
PAYMENT_MODES = (("upi", "UPI"), ("bank_transfer", "Bank Transfer / NEFT / RTGS"), ("neft_rtgs", "NEFT / RTGS / IMPS"), ("cheque", "Cheque"), ("card", "Card"), ("cash", "Cash"), ("other", "Other"))
AMC_FREQUENCIES = (("quarterly", "Quarterly"), ("half_yearly", "Half-Yearly"), ("annual", "Annual"))
TICKET_PRIORITIES = (("low", "Low"), ("medium", "Medium"), ("high", "High"), ("urgent", "Urgent"))
TICKET_STATUSES = (("open", "Open"), ("assigned", "Assigned"), ("in_progress", "In Progress"), ("resolved", "Resolved"), ("closed", "Closed"))

LEAD_INTEGRATION_PROVIDERS = (
    ("google_ads", "Google Ads Lead Forms"),
    ("meta_lead_ads", "Meta Lead Ads (FB / IG)"),
    ("justdial", "Justdial Lead Webhook"),
    ("website_webhook", "Website / Partner Webhook"),
)

# Procurement
PR_STATUSES = (("draft", "Draft"), ("submitted", "Submitted"), ("approved", "Approved"), ("rejected", "Rejected"), ("converted", "Converted to PO"))
PO_STATUSES = (
    ("draft", "Draft"),
    ("pending_approval", "Pending Approval"),
    ("approved", "Approved"),
    ("sent", "Sent"),
    ("partially_received", "Partially Received"),
    ("received", "Fully Received"),
    ("closed", "Closed / Short-Closed"),
    ("cancelled", "Cancelled"),
)
SUPPLIER_BILL_STATUSES = (("unpaid", "Unpaid"), ("partially_paid", "Partially Paid"), ("paid", "Paid"), ("overdue", "Overdue"), ("void", "Void"))
PURCHASE_RETURN_STATUSES = (("completed", "Completed"), ("cancelled", "Cancelled"))

# Accounting & Finance
ACCOUNT_TYPES = (("asset", "Asset"), ("liability", "Liability"), ("equity", "Equity"), ("income", "Income"), ("expense", "Expense"))
EXPENSE_CATEGORIES = (
    ("site_installation", "Site & Installation"),
    ("freight_logistics", "Freight & Logistics"),
    ("subcontractor", "Subcontractor Payout"),
    ("travel_food", "Travel & Conveyance"),
    ("office_admin", "Office & Admin"),
    ("marketing", "Marketing & Lead Gen"),
    ("utility_rent", "Rent & Utilities"),
    ("other", "Other Operating Expense"),
)

# Inventory & Warehouse Extensions
SERIAL_STATUSES = (
    ("available", "Available"),
    ("reserved", "Reserved"),
    ("in_transit", "In Transit"),
    ("issued_to_project", "Issued to Project"),
    ("installed", "Installed"),
    ("warranty_replaced", "Warranty Replaced"),
    ("damaged", "Damaged"),
    ("pending_recovery", "Pending Recovery Review"),
    ("written_off", "Written Off"),
    ("returned_to_supplier", "Returned to Supplier"),
)
TRANSFER_MODES = (("direct", "Direct"), ("two_step", "Two-Step Transit"))
TRANSFER_STATUSES = (
    ("requested", "Requested"),
    ("pending_approval", "Pending Approval"),
    ("dispatched", "Dispatched / In Transit"),
    ("partially_received", "Partially Received"),
    ("received", "Received"),
    ("cancelled", "Cancelled"),
)
TRANSFER_APPROVAL_STATUSES = (("pending", "Pending"), ("approved", "Approved"), ("rejected", "Rejected"))
MOVEMENT_TYPE_LABELS = {
    "opening_stock": "Opening Stock",
    "grn_receipt": "Purchase Receipt (GRN)",
    "grn_damage": "GRN Damaged Inward",
    "stock_adjustment_in": "Stock Adjustment (+)",
    "stock_adjustment_out": "Stock Adjustment (-)",
    "warehouse_transfer_out": "Warehouse Transfer Out",
    "warehouse_transfer_in": "Warehouse Transfer In",
    "warehouse_transfer_cancel": "Warehouse Transfer Cancelled",
    "transfer_damage_in": "Transit Damage",
    "project_reserve": "Project Reservation",
    "project_release": "Project Reservation Release",
    "project_issue": "Project Material Issue",
    "project_consumption": "Project Consumption",
    "project_return_good": "Project Return (Good)",
    "project_return_damaged": "Project Return (Damaged)",
    "project_damage": "Project Site Damage",
    "damage_mark": "Damaged Stock",
    "damage_recovery": "Damage Recovery",
    "damage_writeoff": "Damage Write-Off",
    "supplier_return": "Supplier Return",
    "challan_dispatch": "Challan Dispatch",
    "sales_return_in": "Sales Return (Good)",
    "sales_return_damaged": "Sales Return (Damaged)",
    "warranty_replacement_out": "Warranty Replacement",
}
DAMAGE_RECOVERY_STATUSES = (
    ("pending", "Pending Review"),
    ("approved", "Recovered"),
    ("partially_recovered", "Partially Recovered"),
    ("written_off", "Written Off"),
    ("rejected", "Rejected"),
    ("cancelled", "Cancelled"),
)
PROJECT_MATERIAL_STATUSES = (
    ("planned", "Planned"),
    ("reserved", "Reserved"),
    ("partially_issued", "Partially Issued"),
    ("issued", "Issued"),
    ("installed", "Consumed / Installed"),
    ("returned", "Returned"),
    ("cancelled", "Cancelled"),
)
PROJECT_SYSTEM_TYPES = (("on_grid", "On-Grid"), ("hybrid", "Hybrid"), ("off_grid", "Off-Grid"))
CHALLAN_TYPES = (("project_dispatch", "Project Dispatch"), ("transfer_dispatch", "Inter-Warehouse Transfer"), ("replacement", "Warranty Replacement"))
CHALLAN_STATUSES = (("dispatched", "Dispatched"), ("in_transit", "In Transit"), ("delivered", "Delivered"), ("cancelled", "Cancelled"))
STOCK_AUDIT_STATUSES = (("in_progress", "In Progress"), ("reconciled", "Reconciled"), ("cancelled", "Cancelled"))
RECOVERY_SOURCES = (("supplier_claim", "Supplier Claim"), ("insurance", "Transit / Site Insurance"), ("internal_repair", "Internal Refurbish"), ("other", "Other"))

# Accounting & Journal Extensions
JOURNAL_STATUSES = (("draft", "Draft"), ("posted", "Posted"), ("reversed", "Reversed"))
BANK_ACCOUNT_KINDS = (("bank", "Bank Account"), ("cash", "Cash in Hand"))
EXPENSE_STATUSES = (("draft", "Draft"), ("approved", "Approved"), ("posted", "Posted"), ("void", "Void"))

# Sales Extensions
SALES_ORDER_STATUSES = (("confirmed", "Confirmed"), ("in_progress", "In Progress"), ("fulfilled", "Fulfilled"), ("cancelled", "Cancelled"))
SALES_RETURN_STATUSES = (("completed", "Completed"), ("cancelled", "Cancelled"))
COMMUNICATION_CHANNELS = (("whatsapp", "WhatsApp"), ("email", "Email"), ("call", "Phone Call"), ("sms", "SMS"))
COMMUNICATION_DIRECTIONS = (("outbound", "Outbound"), ("inbound", "Inbound"))
COMMUNICATION_STATUSES = (("logged", "Logged"), ("sent", "Sent"), ("delivered", "Delivered"), ("failed", "Failed"))
QUOTATION_RESPONSE_TYPES = (("accepted", "Accepted"), ("rejected", "Rejected"), ("change_requested", "Changes Requested"))

# Project QC & Regulatory
QC_STATUSES = (("pending", "Pending"), ("passed", "Passed"), ("failed", "Failed"))
REGULATORY_MILESTONE_TYPES = (
    ("discom_application", "DISCOM Portal Application"),
    ("technical_feasibility", "Technical Feasibility Approval"),
    ("ceig_approval", "CEIG / Electrical Safety Approval"),
    ("net_meter_installation", "Net Meter Installation"),
    ("commissioning_inspection", "Commissioning & Inspection"),
    ("subsidy_claim", "PM Surya Ghar Subsidy Claim"),
    ("subsidy_disbursed", "Subsidy Disbursed"),
)
REGULATORY_MILESTONE_STATUSES = (("not_started", "Not Started"), ("submitted", "Submitted"), ("approved", "Approved"), ("completed", "Completed"), ("rejected", "Rejected"))

# HR & Payroll
EMPLOYEE_STATUSES = (("active", "Active"), ("on_notice", "On Notice"), ("inactive", "Inactive"), ("terminated", "Terminated"))
EMPLOYMENT_TYPES = (("full_time", "Full-Time"), ("contract", "Contract"), ("field_tech", "Field Technician"))
ATTENDANCE_STATUSES = (("present", "Present"), ("field_site", "Field Site"), ("half_day", "Half Day"), ("on_leave", "On Leave"), ("absent", "Absent"))
LEAVE_TYPES = (("casual", "Casual Leave"), ("sick", "Sick Leave"), ("earned", "Earned Leave"), ("unpaid", "Unpaid Leave"))
LEAVE_STATUSES = (("pending", "Pending"), ("approved", "Approved"), ("rejected", "Rejected"), ("cancelled", "Cancelled"))
PAYROLL_STATUSES = (("draft", "Draft"), ("processed", "Processed"), ("paid", "Paid"))

# Service Warranty Claims
WARRANTY_STATUSES = (("active", "Active"), ("expired", "Expired"), ("claimed", "Claimed"), ("void", "Void"))
AMC_STATUSES = (("active", "Active"), ("paused", "Paused"), ("expired", "Expired"), ("cancelled", "Cancelled"))
WARRANTY_CLAIM_TYPES = (("oem_replacement", "OEM Replacement"), ("repair", "Field Repair"), ("credit", "Credit / Adjustment"))
WARRANTY_CLAIM_STATUSES = (("submitted", "Submitted"), ("approved", "Approved"), ("replacement_issued", "Replacement Issued"), ("resolved", "Resolved"), ("rejected", "Rejected"))
COPILOT_MESSAGE_ROLES = (("user", "User"), ("assistant", "Assistant"))

# Solar Calculator (Segments, Orientation & Net Metering Settlement)
SOLAR_SEGMENTS = (
    ("residential", "Residential Solar (LT-I Domestic)"),
    ("commercial", "Commercial Solar (LT-II Non-Residential)"),
    ("industrial", "Industrial Solar (LT-V Industry)"),
)
SOLAR_SETTLEMENT_MODES = (
    ("net_metering", "Net Metering (MERC 1:1 Cycle Offset + Annual APPC)"),
    ("net_billing", "Net Billing / Gross Export Settlement"),
    ("behind_meter", "Zero Export / Behind-the-Meter Self-Consumption"),
)
ROOF_TILT_ORIENTATIONS = (
    ("south_optimal", "South-Facing Optimal Tilt (~18-20°)", 1.00),
    ("flat_ballasted", "RCC Flat Roof (Low Tilt 10-12°)", 0.97),
    ("east_west", "East-West Split / Shed Slope", 0.93),
    ("north_suboptimal", "North-Facing / Sub-Optimal Tilt", 0.82),
)

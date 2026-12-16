"""Pan-India States/UTs, Electricity DISCOM Registry & Verified SERC Tariff Schedules.

Policy Rule:
- Only tariffs verified from official SERC/DISCOM tariff orders carry `verified=True`.
- States/DISCOMs without verified slab tables in code NEVER fall back silently to another
  state's rates (e.g. MSEDCL); they require either Admin-configured schedules or an
  explicitly labeled Custom Flat Tariff estimate.
"""
from __future__ import annotations

import copy
from typing import Any

# ==============================================================================
# ALL 28 INDIAN STATES & 8 UNION TERRITORIES (Reference GHI & Ambient Loss)
# Note: Irradiation values are macro state/city estimates for preliminary sizing;
# location-specific PVGIS/NSRDB checks are recommended for binding EPC warranties.
# ==============================================================================
INDIA_STATES_UTS: dict[str, dict[str, Any]] = {
    "AN": {"name": "Andaman & Nicobar Islands", "type": "UT", "ghi": 4.70, "tempLossPct": 6.0},
    "AP": {"name": "Andhra Pradesh", "type": "State", "ghi": 5.35, "tempLossPct": 7.0},
    "AR": {"name": "Arunachal Pradesh", "type": "State", "ghi": 4.20, "tempLossPct": 4.5},
    "AS": {"name": "Assam", "type": "State", "ghi": 4.45, "tempLossPct": 5.5},
    "BR": {"name": "Bihar", "type": "State", "ghi": 4.90, "tempLossPct": 6.5},
    "CH": {"name": "Chandigarh", "type": "UT", "ghi": 5.05, "tempLossPct": 6.0},
    "CG": {"name": "Chhattisgarh", "type": "State", "ghi": 5.25, "tempLossPct": 7.0},
    "DN": {"name": "Dadra & Nagar Haveli and Daman & Diu", "type": "UT", "ghi": 5.20, "tempLossPct": 6.5},
    "DL": {"name": "Delhi (NCT)", "type": "UT", "ghi": 4.85, "tempLossPct": 6.8},
    "GA": {"name": "Goa", "type": "State", "ghi": 5.05, "tempLossPct": 6.0},
    "GJ": {"name": "Gujarat", "type": "State", "ghi": 5.45, "tempLossPct": 7.2},
    "HR": {"name": "Haryana", "type": "State", "ghi": 5.05, "tempLossPct": 6.5},
    "HP": {"name": "Himachal Pradesh", "type": "State", "ghi": 4.95, "tempLossPct": 4.0},
    "JK": {"name": "Jammu & Kashmir", "type": "UT", "ghi": 4.85, "tempLossPct": 4.5},
    "JH": {"name": "Jharkhand", "type": "State", "ghi": 5.05, "tempLossPct": 6.5},
    "KA": {"name": "Karnataka", "type": "State", "ghi": 5.20, "tempLossPct": 6.0},
    "KL": {"name": "Kerala", "type": "State", "ghi": 4.80, "tempLossPct": 5.8},
    "LA": {"name": "Ladakh", "type": "UT", "ghi": 5.80, "tempLossPct": 3.0},
    "LD": {"name": "Lakshadweep", "type": "UT", "ghi": 5.10, "tempLossPct": 6.0},
    "MP": {"name": "Madhya Pradesh", "type": "State", "ghi": 5.25, "tempLossPct": 7.0},
    "MH": {"name": "Maharashtra", "type": "State", "ghi": 5.18, "tempLossPct": 6.2},
    "MN": {"name": "Manipur", "type": "State", "ghi": 4.55, "tempLossPct": 5.0},
    "ML": {"name": "Meghalaya", "type": "State", "ghi": 4.40, "tempLossPct": 4.8},
    "MZ": {"name": "Mizoram", "type": "State", "ghi": 4.60, "tempLossPct": 5.0},
    "NL": {"name": "Nagaland", "type": "State", "ghi": 4.45, "tempLossPct": 4.8},
    "OD": {"name": "Odisha", "type": "State", "ghi": 5.05, "tempLossPct": 6.8},
    "PY": {"name": "Puducherry", "type": "UT", "ghi": 5.15, "tempLossPct": 6.5},
    "PB": {"name": "Punjab", "type": "State", "ghi": 4.95, "tempLossPct": 6.2},
    "RJ": {"name": "Rajasthan", "type": "State", "ghi": 5.65, "tempLossPct": 7.8},
    "SK": {"name": "Sikkim", "type": "State", "ghi": 4.25, "tempLossPct": 4.0},
    "TN": {"name": "Tamil Nadu", "type": "State", "ghi": 5.10, "tempLossPct": 6.8},
    "TS": {"name": "Telangana", "type": "State", "ghi": 5.20, "tempLossPct": 7.0},
    "TR": {"name": "Tripura", "type": "State", "ghi": 4.55, "tempLossPct": 5.5},
    "UP": {"name": "Uttar Pradesh", "type": "State", "ghi": 4.95, "tempLossPct": 6.5},
    "UK": {"name": "Uttarakhand", "type": "State", "ghi": 5.05, "tempLossPct": 4.8},
    "WB": {"name": "West Bengal", "type": "State", "ghi": 4.75, "tempLossPct": 6.2},
}

# ==============================================================================
# ELECTRICITY DISTRIBUTION COMPANIES (DISCOMs) ACROSS INDIA
# ==============================================================================
INDIA_DISCOMS: dict[str, dict[str, Any]] = {
    # Maharashtra (multiple DISCOMs in Mumbai vs rest of state)
    "msedcl": {"code": "msedcl", "name": "MSEDCL (Mahavitaran)", "state": "MH", "cities": ["pune", "nagpur", "nashik", "thane", "navi mumbai", "sambhajinagar", "aurangabad", "solapur", "kolhapur", "satara", "ahmednagar", "jalgaon", "amravati"], "serc": "MERC", "verifiedTariffs": True, "netMeteringCapKw": 5000, "netMeteringNote": "MERC Grid Interactive Rooftop RE Regs 2019 (1:1 cycle offset up to sanctioned load; annual surplus settled at APPC)."},
    "adani_mumbai": {"code": "adani_mumbai", "name": "Adani Electricity Mumbai Ltd (AEML)", "state": "MH", "cities": ["mumbai", "suburban mumbai", "thane", "mira", "bhayandar"], "serc": "MERC", "verifiedTariffs": False, "netMeteringCapKw": 5000, "netMeteringNote": "MERC Rooftop RE Regulations apply; verify AEML tariff category rates on bill or configure in Admin Settings."},
    "tata_power_mumbai": {"code": "tata_power_mumbai", "name": "Tata Power Company (Mumbai Distribution)", "state": "MH", "cities": ["mumbai", "suburban mumbai"], "serc": "MERC", "verifiedTariffs": False, "netMeteringCapKw": 5000, "netMeteringNote": "MERC Rooftop RE Regulations apply; verify Tata Power Mumbai tariff rates on bill or configure in Admin Settings."},
    "best_mumbai": {"code": "best_mumbai", "name": "BEST Undertaking (Mumbai City)", "state": "MH", "cities": ["mumbai", "south mumbai", "dadar", "colaba"], "serc": "MERC", "verifiedTariffs": False, "netMeteringCapKw": 5000, "netMeteringNote": "MERC Rooftop RE Regulations apply; verify BEST Mumbai tariff schedule on customer bill."},

    # Delhi (DERC uniform domestic slabs verified; non-domestic requires bill rate/admin config)
    "brpl": {"code": "brpl", "name": "BSES Rajdhani Power Ltd (BRPL)", "state": "DL", "cities": ["new delhi", "south delhi", "west delhi", "dwarka", "saket"], "serc": "DERC", "verifiedTariffs": True, "netMeteringCapKw": 5000, "netMeteringNote": "DERC Net Metering Regulations (subject to PPAC & applicable DERC settlement rules)."},
    "bypl": {"code": "bypl", "name": "BSES Yamuna Power Ltd (BYPL)", "state": "DL", "cities": ["east delhi", "central delhi", "laxmi nagar", "shahdara"], "serc": "DERC", "verifiedTariffs": True, "netMeteringCapKw": 5000, "netMeteringNote": "DERC Net Metering Regulations (subject to PPAC & applicable DERC settlement rules)."},
    "tpddl": {"code": "tpddl", "name": "Tata Power Delhi Distribution Ltd (TPDDL)", "state": "DL", "cities": ["north delhi", "rohini", "pitampura", "model town"], "serc": "DERC", "verifiedTariffs": True, "netMeteringCapKw": 5000, "netMeteringNote": "DERC Net Metering Regulations (subject to PPAC & applicable DERC settlement rules)."},
    "ndmc": {"code": "ndmc", "name": "New Delhi Municipal Council (NDMC)", "state": "DL", "cities": ["new delhi", "connaught place", "chanakyapuri"], "serc": "DERC", "verifiedTariffs": False, "netMeteringCapKw": 5000, "netMeteringNote": "DERC Net Metering applies; confirm NDMC bill tariff category."},

    # Gujarat (GUVNL DISCOMs verified for RGP Urban Domestic; Torrent requires verification)
    "dgvcl": {"code": "dgvcl", "name": "DGVCL (Dakshin Gujarat Vij Co.)", "state": "GJ", "cities": ["vapi", "bharuch", "navsari", "valsad", "surat rural"], "serc": "GERC", "verifiedTariffs": True, "netMeteringCapKw": 1000, "netMeteringNote": "GERC Net Metering (surplus domestic export settled at GERC APPC/prescribed rate ~₹2.25/u ref; verify current order)."},
    "mgvcl": {"code": "mgvcl", "name": "MGVCL (Madhya Gujarat Vij Co.)", "state": "GJ", "cities": ["vadodara", "anand", "nadiad", "godhra"], "serc": "GERC", "verifiedTariffs": True, "netMeteringCapKw": 1000, "netMeteringNote": "GERC Net Metering Regulations (verify FPPPA circular on bill)."},
    "pgvcl": {"code": "pgvcl", "name": "PGVCL (Paschim Gujarat Vij Co.)", "state": "GJ", "cities": ["rajkot", "jamnagar", "bhavnagar", "junagadh", "bhuj"], "serc": "GERC", "verifiedTariffs": True, "netMeteringCapKw": 1000, "netMeteringNote": "GERC Net Metering Regulations (verify FPPPA circular on bill)."},
    "ugvcl": {"code": "ugvcl", "name": "UGVCL (Uttar Gujarat Vij Co.)", "state": "GJ", "cities": ["gandhinagar", "mehsana", "ahmedabad rural", "palanpur"], "serc": "GERC", "verifiedTariffs": True, "netMeteringCapKw": 1000, "netMeteringNote": "GERC Net Metering Regulations (verify FPPPA circular on bill)."},
    "torrent_gj": {"code": "torrent_gj", "name": "Torrent Power (Ahmedabad / Surat)", "state": "GJ", "cities": ["ahmedabad", "surat", "gandhinagar"], "serc": "GERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "Torrent Power urban schedule differs slightly from GUVNL; enter bill rate or configure in Admin Settings."},

    # Karnataka (KERC verified LT-2, LT-3, LT-5)
    "bescom": {"code": "bescom", "name": "BESCOM (Bangalore Electricity Supply Co.)", "state": "KA", "cities": ["bengaluru", "bangalore", "tumakuru", "kolar", "davangere"], "serc": "KERC", "verifiedTariffs": True, "netMeteringCapKw": 1000, "netMeteringNote": "KERC Distributed Solar PV (DSPV) framework (up to 1 MW; export rate differs for subsidized vs non-subsidized systems)."},
    "mescom": {"code": "mescom", "name": "MESCOM (Mangalore Electricity Supply Co.)", "state": "KA", "cities": ["mangaluru", "mangalore", "udupi", "shivamogga"], "serc": "KERC", "verifiedTariffs": True, "netMeteringCapKw": 1000, "netMeteringNote": "KERC DSPV framework applies across Karnataka ESCOMs."},
    "hescom": {"code": "hescom", "name": "HESCOM (Hubli Electricity Supply Co.)", "state": "KA", "cities": ["hubballi", "hubli", "dharwad", "belagavi", "vijayapura"], "serc": "KERC", "verifiedTariffs": True, "netMeteringCapKw": 1000, "netMeteringNote": "KERC DSPV framework applies across Karnataka ESCOMs."},
    "gescom": {"code": "gescom", "name": "GESCOM (Gulbarga Electricity Supply Co.)", "state": "KA", "cities": ["kalaburagi", "gulbarga", "ballari", "raichur", "bidar"], "serc": "KERC", "verifiedTariffs": True, "netMeteringCapKw": 1000, "netMeteringNote": "KERC DSPV framework applies across Karnataka ESCOMs."},
    "cesc_ka": {"code": "cesc_ka", "name": "CESC Mysuru (Chamundeshwari ESCOM)", "state": "KA", "cities": ["mysuru", "mysore", "mandya", "hassan"], "serc": "KERC", "verifiedTariffs": True, "netMeteringCapKw": 1000, "netMeteringNote": "KERC DSPV framework applies across Karnataka ESCOMs."},

    # Major Other States (DISCOMs listed cleanly; marked unverified unless admin configures schedule)
    "tangedco": {"code": "tangedco", "name": "TNPDCL / TANGEDCO (Tamil Nadu)", "state": "TN", "cities": ["chennai", "coimbatore", "madurai", "trichy", "salem"], "serc": "TNERC", "verifiedTariffs": False, "netMeteringCapKw": 999, "netMeteringNote": "TNERC solar net-metering/net-billing rules apply; verify tariff slab on bill."},
    "tsspdcl": {"code": "tsspdcl", "name": "TGSPDCL / TSSPDCL (Telangana Southern)", "state": "TS", "cities": ["hyderabad", "secunderabad", "rangareddy", "nalgonda"], "serc": "TGERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "TGERC Net Metering Regulations apply; verify tariff on bill."},
    "tsnpdcl": {"code": "tsnpdcl", "name": "TGNPDCL / TSNPDCL (Telangana Northern)", "state": "TS", "cities": ["warangal", "karimnagar", "nizamabad", "khammam"], "serc": "TGERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "TGERC Net Metering Regulations apply; verify tariff on bill."},
    "jvvnl": {"code": "jvvnl", "name": "JVVNL (Jaipur Vidyut Vitran Nigam)", "state": "RJ", "cities": ["jaipur", "kota", "alwar", "bharatpur"], "serc": "RERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "RERC Rooftop Solar Net Metering Regulations apply; verify tariff on bill."},
    "avvnl": {"code": "avvnl", "name": "AVVNL (Ajmer Vidyut Vitran Nigam)", "state": "RJ", "cities": ["ajmer", "udaipur", "bhilwara", "sikar"], "serc": "RERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "RERC Rooftop Solar Net Metering Regulations apply; verify tariff on bill."},
    "jdvvnl": {"code": "jdvvnl", "name": "JdVVNL (Jodhpur Vidyut Vitran Nigam)", "state": "RJ", "cities": ["jodhpur", "bikaner", "jaisalmer", "barmer"], "serc": "RERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "RERC Rooftop Solar Net Metering Regulations apply; verify tariff on bill."},
    "pvvnl": {"code": "pvvnl", "name": "PVVNL (Paschimanchal UP)", "state": "UP", "cities": ["noida", "ghaziabad", "meerut", "moradabad"], "serc": "UPERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "UPERC RSPV Regulations (note commercial net-billing vs residential net-metering rules in UP)."},
    "mvvnl": {"code": "mvvnl", "name": "MVVNL (Madhyanchal UP)", "state": "UP", "cities": ["lucknow", "bareilly", "ayodhya"], "serc": "UPERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "UPERC RSPV Regulations apply; verify UP tariff on bill."},
    "dvvnl": {"code": "dvvnl", "name": "DVVNL (Dakshinanchal UP)", "state": "UP", "cities": ["agra", "mathura", "aligarh", "jhansi"], "serc": "UPERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "UPERC RSPV Regulations apply; verify UP tariff on bill."},
    "puvvnl": {"code": "puvvnl", "name": "PuVVNL (Purvanchal UP)", "state": "UP", "cities": ["varanasi", "prayagraj", "gorakhpur"], "serc": "UPERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "UPERC RSPV Regulations apply; verify UP tariff on bill."},
    "npcl": {"code": "npcl", "name": "Noida Power Company Ltd (NPCL)", "state": "UP", "cities": ["greater noida"], "serc": "UPERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "UPERC RSPV Regulations apply; verify NPCL tariff on bill."},
    "mpmkvvcl": {"code": "mpmkvvcl", "name": "MPMKVVCL (MP Central / Bhopal)", "state": "MP", "cities": ["bhopal", "gwalior", "itarsi"], "serc": "MPERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "MPERC Rooftop Solar Net Metering applies; verify MP tariff on bill."},
    "mppkvvcl": {"code": "mppkvvcl", "name": "MPPKVVCL (MP Western / Indore)", "state": "MP", "cities": ["indore", "ujjain", "dewas", "ratlam"], "serc": "MPERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "MPERC Rooftop Solar Net Metering applies; verify MP tariff on bill."},
    "mppokvvcl": {"code": "mppokvvcl", "name": "MPPoKVVCL (MP Eastern / Jabalpur)", "state": "MP", "cities": ["jabalpur", "rewa", "sagar", "satna"], "serc": "MPERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "MPERC Rooftop Solar Net Metering applies; verify MP tariff on bill."},
    "apspdcl": {"code": "apspdcl", "name": "APSPDCL / APCPDCL (Andhra Pradesh)", "state": "AP", "cities": ["vijayawada", "guntur", "tirupati", "visakhapatnam"], "serc": "APERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "APERC Grid Interactive Solar Regulations apply; verify bill tariff."},
    "uhbvn": {"code": "uhbvn", "name": "UHBVN / DHBVN (Haryana)", "state": "HR", "cities": ["gurugram", "gurgaon", "faridabad", "panchkula", "karnal", "hisar"], "serc": "HERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "HERC Rooftop Solar Regulations apply; verify bill tariff."},
    "pspcl": {"code": "pspcl", "name": "PSPCL (Punjab State Power Corp.)", "state": "PB", "cities": ["ludhiana", "amritsar", "jalandhar", "patiala", "mohali"], "serc": "PSERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "PSERC Grid Interactive Rooftop Solar applies; verify bill tariff."},
    "kseb": {"code": "kseb", "name": "KSEB (Kerala State Electricity Board)", "state": "KL", "cities": ["kochi", "thiruvananthapuram", "kozhikode", "thrissur"], "serc": "KSERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "KSERC Renewable Energy & Net Metering Regulations apply."},
    "wbsedcl": {"code": "wbsedcl", "name": "WBSEDCL (West Bengal State)", "state": "WB", "cities": ["siliguri", "durgapur", "asansol", "howrah"], "serc": "WBERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "WBERC Net Metering / Gross Metering rules apply (note WB capacity thresholds)."},
    "cesc_wb": {"code": "cesc_wb", "name": "CESC Limited (Kolkata)", "state": "WB", "cities": ["kolkata"], "serc": "WBERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "WBERC / CESC Kolkata net-metering eligibility rules apply."},
    "nbpdcl": {"code": "nbpdcl", "name": "NBPDCL / SBPDCL (Bihar)", "state": "BR", "cities": ["patna", "gaya", "muzaffarpur", "bhagalpur"], "serc": "BERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "BERC Rooftop Solar Regulations apply; verify bill tariff."},
    "tpodl": {"code": "tpodl", "name": "TP Central / Western / Northern / Southern Odisha", "state": "OD", "cities": ["bhubaneswar", "cuttack", "rourkela", "puri"], "serc": "OERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "OERC Rooftop Solar Net Metering Regulations apply."},
    "cspdcl": {"code": "cspdcl", "name": "CSPDCL (Chhattisgarh)", "state": "CG", "cities": ["raipur", "bilaspur", "durg", "bhilai"], "serc": "CSERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "CSERC Distributed Renewable Energy Regulations apply."},
    "jvvnl_ga": {"code": "ged", "name": "Goa Electricity Department (GED)", "state": "GA", "cities": ["panaji", "margao", "vasco"], "serc": "JERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "JERC Goa Solar Net Metering Regulations apply."},
    "upcl_uk": {"code": "upcl", "name": "UPCL (Uttarakhand Power Corp.)", "state": "UK", "cities": ["dehradun", "haridwar", "haldwani", "roorkee"], "serc": "UERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "UERC Rooftop Solar Regulations apply."},
    "hpseb": {"code": "hpseb", "name": "HPSEBL (Himachal Pradesh)", "state": "HP", "cities": ["shimla", "solan", "baddi", "dharamshala"], "serc": "HPERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "HPERC Rooftop Solar Regulations apply."},
    "jbvnl": {"code": "jbvnl", "name": "JBVNL / JUSCO (Jharkhand)", "state": "JH", "cities": ["ranchi", "jamshedpur", "dhanbad", "bokaro"], "serc": "JSERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "JSERC Rooftop Solar Regulations apply."},
    "apdcl": {"code": "apdcl", "name": "APDCL (Assam Power Distribution Co.)", "state": "AS", "cities": ["guwahati", "silchar", "dibrugarh", "jorhat"], "serc": "AERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "AERC Rooftop Solar Regulations apply."},
    "ced_ch": {"code": "ced_ch", "name": "Chandigarh Electricity Department", "state": "CH", "cities": ["chandigarh"], "serc": "JERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "JERC Net Metering / Chandigarh UT rules apply."},
    "ped_py": {"code": "ped_py", "name": "Puducherry Electricity Department", "state": "PY", "cities": ["puducherry", "pondicherry", "karaikal"], "serc": "JERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "JERC Net Metering Regulations apply."},
    "other_state_discom": {"code": "other_state_discom", "name": "State Utility / Other Local DISCOM (Manual Entry)", "state": "ALL", "cities": [], "serc": "State SERC", "verifiedTariffs": False, "netMeteringCapKw": 1000, "netMeteringNote": "Verified tariff schedule not loaded for this utility. Enter verified rates from customer bill or Admin Settings."},
}

# ==============================================================================
# VERIFIED TARIFF SCHEDULES (Official State SERC / DISCOM Orders + Custom Flat)
# ==============================================================================
VERIFIED_TARIFF_SCHEDULES: dict[str, dict[str, Any]] = {
    # --- MAHARASHTRA: MSEDCL (MERC Case No. 75 of 2025) ---
    "msedcl_lt1_res_1p": {
        "code": "msedcl_lt1_res_1p",
        "discom": "msedcl",
        "state": "MH",
        "label": "MSEDCL LT-I Residential (Single-Phase)",
        "segment": "residential",
        "tariffMode": "slab",
        "fixedChargeInr": 130.0,
        "fixedChargePerKwInr": 0.0,
        "demandChargePerKvaInr": 0.0,
        "wheelingChargePerKwh": 1.60,
        "electricityDutyPct": 16.0,
        "ppacPct": 0.0,
        "perUnitSurchargeInr": 0.0,
        "facPerKwh": 0.0,
        "todAdjustmentPerKwh": 0.0,
        "slabs": [
            {"upToKwh": 100, "ratePerKwh": 3.96},
            {"upToKwh": 300, "ratePerKwh": 10.80},
            {"upToKwh": 500, "ratePerKwh": 15.03},
            {"upToKwh": None, "ratePerKwh": 17.53},
        ],
        "exportAppcPerKwh": 3.10,
        "effectiveDate": "2025-04-01",
        "sourceNote": "MERC Case No. 75 of 2025 (FY 2025-26 MSEDCL LT-I 1-Ph; monthly FAC varies)",
        "verified": True,
    },
    "msedcl_lt1_res_3p": {
        "code": "msedcl_lt1_res_3p",
        "discom": "msedcl",
        "state": "MH",
        "label": "MSEDCL LT-I Residential (Three-Phase)",
        "segment": "residential",
        "tariffMode": "slab",
        "fixedChargeInr": 435.0,
        "fixedChargePerKwInr": 0.0,
        "demandChargePerKvaInr": 0.0,
        "wheelingChargePerKwh": 1.60,
        "electricityDutyPct": 16.0,
        "ppacPct": 0.0,
        "perUnitSurchargeInr": 0.0,
        "facPerKwh": 0.0,
        "todAdjustmentPerKwh": 0.0,
        "slabs": [
            {"upToKwh": 100, "ratePerKwh": 3.96},
            {"upToKwh": 300, "ratePerKwh": 10.80},
            {"upToKwh": 500, "ratePerKwh": 15.03},
            {"upToKwh": None, "ratePerKwh": 17.53},
        ],
        "exportAppcPerKwh": 3.10,
        "effectiveDate": "2025-04-01",
        "sourceNote": "MERC Case No. 75 of 2025 (FY 2025-26 MSEDCL LT-I 3-Ph; monthly FAC varies)",
        "verified": True,
    },
    "msedcl_lt2_com_lt20": {
        "code": "msedcl_lt2_com_lt20",
        "discom": "msedcl",
        "state": "MH",
        "label": "MSEDCL LT-II Commercial (<= 20 kW)",
        "segment": "commercial",
        "tariffMode": "slab",
        "fixedChargeInr": 500.0,
        "fixedChargePerKwInr": 0.0,
        "demandChargePerKvaInr": 0.0,
        "wheelingChargePerKwh": 1.78,
        "electricityDutyPct": 21.0,
        "ppacPct": 0.0,
        "perUnitSurchargeInr": 0.0,
        "facPerKwh": 0.0,
        "todAdjustmentPerKwh": 0.0,
        "slabs": [{"upToKwh": None, "ratePerKwh": 6.18}],
        "exportAppcPerKwh": 3.10,
        "effectiveDate": "2025-04-01",
        "sourceNote": "MERC Case No. 75 of 2025 (MSEDCL LT-II <=20 kW; verify ToD/FAC on bill)",
        "verified": True,
    },
    "msedcl_lt2_com_gt20": {
        "code": "msedcl_lt2_com_gt20",
        "discom": "msedcl",
        "state": "MH",
        "label": "MSEDCL LT-II Commercial (> 20 kW Demand)",
        "segment": "commercial",
        "tariffMode": "slab",
        "fixedChargeInr": 0.0,
        "fixedChargePerKwInr": 0.0,
        "demandChargePerKvaInr": 450.0,
        "wheelingChargePerKwh": 1.78,
        "electricityDutyPct": 21.0,
        "ppacPct": 0.0,
        "perUnitSurchargeInr": 0.0,
        "facPerKwh": 0.0,
        "todAdjustmentPerKwh": 0.0,
        "slabs": [{"upToKwh": None, "ratePerKwh": 6.18}],
        "exportAppcPerKwh": 3.10,
        "effectiveDate": "2025-04-01",
        "sourceNote": "MERC Case No. 75 of 2025 (MSEDCL LT-II >20 kW kVA demand + kVAh energy)",
        "verified": True,
    },
    "msedcl_lt5_ind_lt20": {
        "code": "msedcl_lt5_ind_lt20",
        "discom": "msedcl",
        "state": "MH",
        "label": "MSEDCL LT-V Industrial (<= 20 kW)",
        "segment": "industrial",
        "tariffMode": "slab",
        "fixedChargeInr": 475.0,
        "fixedChargePerKwInr": 0.0,
        "demandChargePerKvaInr": 0.0,
        "wheelingChargePerKwh": 1.78,
        "electricityDutyPct": 10.0,
        "ppacPct": 0.0,
        "perUnitSurchargeInr": 0.0,
        "facPerKwh": 0.0,
        "todAdjustmentPerKwh": 0.0,
        "slabs": [{"upToKwh": None, "ratePerKwh": 6.05}],
        "exportAppcPerKwh": 3.10,
        "effectiveDate": "2025-04-01",
        "sourceNote": "MERC Case No. 75 of 2025 (MSEDCL LT-V <=20 kW; ED zone-dependent)",
        "verified": True,
    },
    "msedcl_lt5_ind_gt20": {
        "code": "msedcl_lt5_ind_gt20",
        "discom": "msedcl",
        "state": "MH",
        "label": "MSEDCL LT-V Industrial (> 20 kW Demand)",
        "segment": "industrial",
        "tariffMode": "slab",
        "fixedChargeInr": 0.0,
        "fixedChargePerKwInr": 0.0,
        "demandChargePerKvaInr": 400.0,
        "wheelingChargePerKwh": 1.78,
        "electricityDutyPct": 10.0,
        "ppacPct": 0.0,
        "perUnitSurchargeInr": 0.0,
        "facPerKwh": 0.0,
        "todAdjustmentPerKwh": 0.0,
        "slabs": [{"upToKwh": None, "ratePerKwh": 6.05}],
        "exportAppcPerKwh": 3.10,
        "effectiveDate": "2025-04-01",
        "sourceNote": "MERC Case No. 75 of 2025 (MSEDCL LT-V >20 kW kVA demand + PF/ToD)",
        "verified": True,
    },

    # --- DELHI: DERC (BRPL / BYPL / TPDDL Domestic Verified Slabs) ---
    **{
        f"derc_{dcode}_dom": {
            "code": f"derc_{dcode}_dom",
            "discom": dcode,
            "state": "DL",
            "label": f"{dname} — Domestic Residential (DERC Slabs)",
            "segment": "residential",
            "tariffMode": "slab",
            "fixedChargeInr": 0.0,
            "fixedChargePerKwInr": 50.0,
            "loadTieredFixedPerKw": [
                {"upToKw": 2.0, "ratePerKw": 20.0},
                {"upToKw": 5.0, "ratePerKw": 50.0},
                {"upToKw": 15.0, "ratePerKw": 100.0},
                {"upToKw": 25.0, "ratePerKw": 200.0},
                {"upToKw": None, "ratePerKw": 250.0},
            ],
            "demandChargePerKvaInr": 0.0,
            "wheelingChargePerKwh": 0.0,
            "electricityDutyPct": 5.0,
            "ppacPct": 8.0,  # Regulatory surcharge baseline; PPAC varies quarterly
            "perUnitSurchargeInr": 0.0,
            "facPerKwh": 0.0,
            "todAdjustmentPerKwh": 0.0,
            "slabs": [
                {"upToKwh": 200, "ratePerKwh": 3.00},
                {"upToKwh": 400, "ratePerKwh": 4.50},
                {"upToKwh": 800, "ratePerKwh": 6.50},
                {"upToKwh": 1200, "ratePerKwh": 7.00},
                {"upToKwh": None, "ratePerKwh": 8.00},
            ],
            "exportAppcPerKwh": 3.00,
            "effectiveDate": "2025-04-01",
            "sourceNote": "DERC Domestic Tariff Schedule (plus 5% ED & variable PPAC/pension surcharge; excludes <=400 u Delhi subsidy waiver)",
            "verified": True,
        }
        for dcode, dname in (("brpl", "BSES Rajdhani"), ("bypl", "BSES Yamuna"), ("tpddl", "Tata Power-DDL"))
    },

    # --- GUJARAT: GERC GUVNL DISCOMs (RGP Urban Residential Verified) ---
    **{
        f"gerc_{dcode}_rgp_urban": {
            "code": f"gerc_{dcode}_rgp_urban",
            "discom": dcode,
            "state": "GJ",
            "label": f"{dcode.upper()} — Residential RGP Urban (GERC)",
            "segment": "residential",
            "tariffMode": "slab",
            "fixedChargeInr": 25.0,
            "fixedChargePerKwInr": 0.0,
            "loadTieredFixedFlat": [
                {"upToKw": 2.0, "flatInr": 15.0},
                {"upToKw": 4.0, "flatInr": 25.0},
                {"upToKw": 6.0, "flatInr": 45.0},
                {"upToKw": None, "flatInr": 70.0},
            ],
            "demandChargePerKvaInr": 0.0,
            "wheelingChargePerKwh": 0.0,
            "electricityDutyPct": 15.0,
            "ppacPct": 0.0,
            "perUnitSurchargeInr": 0.0,
            "facPerKwh": 2.45,  # Base FPPPA reference (varies per GUVNL quarterly circular)
            "todAdjustmentPerKwh": 0.0,
            "slabs": [
                {"upToKwh": 50, "ratePerKwh": 3.05},
                {"upToKwh": 100, "ratePerKwh": 3.50},
                {"upToKwh": 250, "ratePerKwh": 4.15},
                {"upToKwh": None, "ratePerKwh": 5.20},
            ],
            "exportAppcPerKwh": 2.25,
            "effectiveDate": "2025-04-01",
            "sourceNote": "GERC RGP Urban Tariff Schedule + base FPPPA ₹2.45/u ref + 15% Urban ED (rural ED 7.5%); surplus export ₹2.25/u ref",
            "verified": True,
        }
        for dcode in ("dgvcl", "mgvcl", "pgvcl", "ugvcl")
    },

    # --- KARNATAKA: KERC (BESCOM / MESCOM / HESCOM / GESCOM / CESC) ---
    **{
        f"kerc_{dcode}_lt2_dom": {
            "code": f"kerc_{dcode}_lt2_dom",
            "discom": dcode,
            "state": "KA",
            "label": f"{dcode.upper()} — LT-2 Domestic Residential (KERC)",
            "segment": "residential",
            "tariffMode": "slab",
            "fixedChargeInr": 0.0,
            "fixedChargePerKwInr": 150.0,
            "demandChargePerKvaInr": 0.0,
            "wheelingChargePerKwh": 0.0,
            "electricityDutyPct": 9.0,
            "ppacPct": 0.0,
            "perUnitSurchargeInr": 0.35,  # KERC Pension & Gratuity surcharge ref
            "facPerKwh": 0.0,
            "todAdjustmentPerKwh": 0.0,
            "slabs": [{"upToKwh": None, "ratePerKwh": 5.80}],
            "exportAppcPerKwh": 2.58,
            "effectiveDate": "2025-04-01",
            "sourceNote": "KERC Tariff Order (LT-2 Domestic ₹5.80/u + ₹150/kW fixed + 9% Tax + ₹0.35/u P&G surcharge; FPPCA varies)",
            "verified": True,
        }
        for dcode in ("bescom", "mescom", "hescom", "gescom", "cesc_ka")
    },
    **{
        f"kerc_{dcode}_lt3_com": {
            "code": f"kerc_{dcode}_lt3_com",
            "discom": dcode,
            "state": "KA",
            "label": f"{dcode.upper()} — LT-3 Commercial (KERC)",
            "segment": "commercial",
            "tariffMode": "slab",
            "fixedChargeInr": 0.0,
            "fixedChargePerKwInr": 235.0,
            "demandChargePerKvaInr": 0.0,
            "wheelingChargePerKwh": 0.0,
            "electricityDutyPct": 9.0,
            "ppacPct": 0.0,
            "perUnitSurchargeInr": 0.0,
            "facPerKwh": 0.0,
            "todAdjustmentPerKwh": 0.0,
            "slabs": [{"upToKwh": None, "ratePerKwh": 7.10}],
            "exportAppcPerKwh": 3.11,
            "effectiveDate": "2025-04-01",
            "sourceNote": "KERC Tariff Order (LT-3 Commercial ₹7.10/u + ₹235/kW fixed + 9% Tax; DCR export ₹3.11/u)",
            "verified": True,
        }
        for dcode in ("bescom", "mescom", "hescom", "gescom", "cesc_ka")
    },
    **{
        f"kerc_{dcode}_lt5_ind": {
            "code": f"kerc_{dcode}_lt5_ind",
            "discom": dcode,
            "state": "KA",
            "label": f"{dcode.upper()} — LT-5 Industrial (KERC)",
            "segment": "industrial",
            "tariffMode": "slab",
            "fixedChargeInr": 0.0,
            "fixedChargePerKwInr": 221.0,  # ₹165/HP (~₹221/kW)
            "demandChargePerKvaInr": 0.0,
            "wheelingChargePerKwh": 0.0,
            "electricityDutyPct": 9.0,
            "ppacPct": 0.0,
            "perUnitSurchargeInr": 0.0,
            "facPerKwh": 0.0,
            "todAdjustmentPerKwh": 0.0,
            "slabs": [{"upToKwh": None, "ratePerKwh": 5.20}],
            "exportAppcPerKwh": 3.11,
            "effectiveDate": "2025-04-01",
            "sourceNote": "KERC Tariff Order (LT-5 Industrial ₹5.20/u + ~₹165/HP fixed + 9% Tax; DCR export ₹3.11/u)",
            "verified": True,
        }
        for dcode in ("bescom", "mescom", "hescom", "gescom", "cesc_ka")
    },

    # --- UNIVERSAL CUSTOM / OVERRIDDEN FLAT TARIFF ---
    "custom_flat": {
        "code": "custom_flat",
        "discom": "ANY",
        "state": "ANY",
        "label": "Custom / Overridden Flat Tariff (Estimate)",
        "segment": "any",
        "tariffMode": "flat_custom",
        "fixedChargeInr": 0.0,
        "fixedChargePerKwInr": 0.0,
        "demandChargePerKvaInr": 0.0,
        "wheelingChargePerKwh": 0.0,
        "electricityDutyPct": 0.0,
        "ppacPct": 0.0,
        "perUnitSurchargeInr": 0.0,
        "facPerKwh": 0.0,
        "todAdjustmentPerKwh": 0.0,
        "slabs": [{"upToKwh": None, "ratePerKwh": 8.0}],
        "exportAppcPerKwh": 3.00,
        "effectiveDate": "",
        "sourceNote": "Custom flat energy rate entered by user/admin (Estimate).",
        "verified": False,
    },
}


def resolve_state_code(raw_state: str | None) -> str:
    txt = (raw_state or "").strip()
    if not txt:
        return ""
    up = txt.upper()
    if up in INDIA_STATES_UTS:
        return up
    low = txt.lower()
    for code, meta in INDIA_STATES_UTS.items():
        if meta["name"].lower() == low or low in meta["name"].lower():
            return code
    return ""


def get_discoms_for_state(state_code: str | None, city: str | None = None) -> list[dict[str, Any]]:
    st = resolve_state_code(state_code)
    city_l = (city or "").strip().lower()
    out: list[dict[str, Any]] = []
    for d in INDIA_DISCOMS.values():
        if d["state"] == st or d["state"] == "ALL":
            out.append(copy.deepcopy(d))
    if city_l:
        out.sort(key=lambda d: (0 if any(c in city_l or city_l in c for c in d.get("cities", [])) else 1, 0 if d["verifiedTariffs"] else 1))
    else:
        out.sort(key=lambda d: (0 if d["state"] != "ALL" else 1, 0 if d["verifiedTariffs"] else 1))
    return out


def detect_discom_from_bill_or_city(state_code: str | None, city: str | None, bill_consumer_no: str | None = None) -> str:
    """Best-effort identification of DISCOM using state, city, or consumer number length hint."""
    st = resolve_state_code(state_code)
    cno = "".join(ch for ch in (bill_consumer_no or "") if ch.isalnum())
    city_l = (city or "").strip().lower()

    if st == "MH":
        if "mumbai" in city_l:
            if cno and len(cno) == 9:
                return "adani_mumbai"
            if cno and len(cno) == 10:
                return "best_mumbai"
            if cno and len(cno) == 12 and cno.startswith("9"):
                return "tata_power_mumbai"
            return "adani_mumbai"
        return "msedcl"

    discoms = get_discoms_for_state(st, city)
    for d in discoms:
        if d["code"] != "other_state_discom":
            return d["code"]
    return "other_state_discom"


def get_tariffs_for_discom(
    discom_code: str | None,
    *,
    state_code: str | None = None,
    all_tariffs: dict[str, dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Return ONLY tariffs applicable to the selected DISCOM/state, plus Custom Flat Tariff."""
    pool = all_tariffs or VERIFIED_TARIFF_SCHEDULES
    dc = (discom_code or "").strip().lower()
    st = resolve_state_code(state_code)
    matched: list[dict[str, Any]] = []
    for t in pool.values():
        if t.get("code") == "custom_flat":
            continue
        t_dc = str(t.get("discom") or "").lower()
        t_st = str(t.get("state") or "").upper()
        if dc and t_dc == dc and (not st or t_st in (st, "ANY")):
            matched.append(copy.deepcopy(t))
    custom_entry = copy.deepcopy(pool.get("custom_flat", VERIFIED_TARIFF_SCHEDULES["custom_flat"]))
    matched.append(custom_entry)
    return matched

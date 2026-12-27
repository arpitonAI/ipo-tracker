// 100% Fictional Seed Data for Phase 1–2 Interactive Prototype
// Zero real user data, zero real PANs, zero real Demat or bank numbers.

import { CapitalLedgerEngine } from "./ledger";
import { InvestorAccount, IpoRecord, LAKH_2, LAKH_5, rs } from "./types";

export const PROTOTYPE_NOW_ISO = "2026-12-27T14:30:00+05:30"; // 2:30 PM IST (1:00 PM Dubai GST)

export const FICTIONAL_INVESTORS: InvestorAccount[] = [
  {
    id: "INV-01",
    fullName: "Aarohi Deshmukh",
    entityType: "individual",
    maskedPan: "XXXXX1042A",
    panHash: "FICT-PAN-01",
    defaultDematId: "DM-01A",
    defaultBankId: "BK-01A",
    demats: [
      { id: "DM-01A", broker: "Zerodha", maskedDemat: "12081600-XXXX1042", isPrimary: true },
      { id: "DM-01B", broker: "ICICI Direct", maskedDemat: "IN302679-XXXX7714", isPrimary: false },
    ],
    banks: [{ id: "BK-01A", bankName: "HDFC Bank", maskedAccount: "XXXX4102", asbaSupported: true, upiSupported: true }],
    eligibleShareholderIpos: ["IPO-AARAV"],
    eligibleEmployeeIpos: ["IPO-AARAV"],
  },
  {
    id: "INV-02",
    fullName: "Abhinav Kulkarni",
    entityType: "individual",
    maskedPan: "XXXXX2198B",
    panHash: "FICT-PAN-02",
    defaultDematId: "DM-02A",
    defaultBankId: "BK-02A",
    demats: [{ id: "DM-02A", broker: "Groww", maskedDemat: "12088700-XXXX2198", isPrimary: true }],
    banks: [{ id: "BK-02A", bankName: "ICICI Bank", maskedAccount: "XXXX8321", asbaSupported: true, upiSupported: true }],
    eligibleShareholderIpos: ["IPO-AARAV"],
  },
  {
    id: "INV-03",
    fullName: "Aditi Subramanian",
    entityType: "individual",
    maskedPan: "XXXXX3301C",
    panHash: "FICT-PAN-03",
    defaultDematId: "DM-03A",
    defaultBankId: "BK-03A",
    demats: [{ id: "DM-03A", broker: "Zerodha", maskedDemat: "12081600-XXXX3301", isPrimary: true }],
    banks: [{ id: "BK-03A", bankName: "State Bank of India", maskedAccount: "XXXX9014", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-04",
    fullName: "Ananya Chatterjee",
    entityType: "individual",
    maskedPan: "XXXXX4412D",
    panHash: "FICT-PAN-04",
    defaultDematId: "DM-04A",
    defaultBankId: "BK-04A",
    demats: [
      { id: "DM-04A", broker: "Kotak Neo", maskedDemat: "IN300214-XXXX4412", isPrimary: true },
      { id: "DM-04B", broker: "Zerodha", maskedDemat: "12081600-XXXX8810", isPrimary: false },
    ],
    banks: [{ id: "BK-04A", bankName: "Kotak Mahindra Bank", maskedAccount: "XXXX5510", asbaSupported: true, upiSupported: true }],
    eligibleEmployeeIpos: ["IPO-AARAV"],
  },
  {
    id: "INV-05",
    fullName: "Bharati Nair",
    entityType: "individual",
    maskedPan: "XXXXX5529E",
    panHash: "FICT-PAN-05",
    defaultDematId: "DM-05A",
    defaultBankId: "BK-05A",
    demats: [{ id: "DM-05A", broker: "HDFC Securities", maskedDemat: "IN301549-XXXX5529", isPrimary: true }],
    banks: [{ id: "BK-05A", bankName: "HDFC Bank", maskedAccount: "XXXX6120", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-06",
    fullName: "Chaitanya Joshi HUF",
    entityType: "huf",
    maskedPan: "XXXXX6634F",
    panHash: "FICT-PAN-06",
    defaultDematId: "DM-06A",
    defaultBankId: "BK-06A",
    demats: [{ id: "DM-06A", broker: "Zerodha", maskedDemat: "12081600-XXXX6634", isPrimary: true }],
    banks: [{ id: "BK-06A", bankName: "AU Small Finance Bank", maskedAccount: "XXXX3390", asbaSupported: true, upiSupported: true }],
    eligibleShareholderIpos: ["IPO-AARAV"],
  },
  {
    id: "INV-07",
    fullName: "Devika Menon",
    entityType: "individual",
    maskedPan: "XXXXX7741G",
    panHash: "FICT-PAN-07",
    defaultDematId: "DM-07A",
    defaultBankId: "BK-07A",
    demats: [{ id: "DM-07A", broker: "Angel One", maskedDemat: "12033200-XXXX7741", isPrimary: true }],
    banks: [{ id: "BK-07A", bankName: "Axis Bank", maskedAccount: "XXXX2940", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-08",
    fullName: "Eshanvi Malhotra",
    entityType: "individual",
    maskedPan: "XXXXX8852H",
    panHash: "FICT-PAN-08",
    defaultDematId: "DM-08A",
    defaultBankId: "BK-08A",
    demats: [{ id: "DM-08A", broker: "Zerodha", maskedDemat: "12081600-XXXX8852", isPrimary: true }],
    banks: [{ id: "BK-08A", bankName: "ICICI Bank", maskedAccount: "XXXX7745", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-09",
    fullName: "Gaurav Bansal HUF",
    entityType: "huf",
    maskedPan: "XXXXX9963J",
    panHash: "FICT-PAN-09",
    defaultDematId: "DM-09A",
    defaultBankId: "BK-09A",
    demats: [
      { id: "DM-09A", broker: "HDFC Securities", maskedDemat: "IN301549-XXXX9963", isPrimary: true },
      { id: "DM-09B", broker: "Zerodha", maskedDemat: "12081600-XXXX1189", isPrimary: false },
    ],
    banks: [{ id: "BK-09A", bankName: "HDFC Bank", maskedAccount: "XXXX1984", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-10",
    fullName: "Harshvardhan Sengupta",
    entityType: "individual",
    maskedPan: "XXXXX1174K",
    panHash: "FICT-PAN-10",
    defaultDematId: "DM-10A",
    defaultBankId: "BK-10A",
    demats: [{ id: "DM-10A", broker: "Upstox", maskedDemat: "12081800-XXXX1174", isPrimary: true }],
    banks: [{ id: "BK-10A", bankName: "State Bank of India", maskedAccount: "XXXX4820", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-11",
    fullName: "Ishita Raghavan",
    entityType: "individual",
    maskedPan: "XXXXX2285L",
    panHash: "FICT-PAN-11",
    defaultDematId: "DM-11A",
    defaultBankId: "BK-11A",
    demats: [{ id: "DM-11A", broker: "Zerodha", maskedDemat: "12081600-XXXX2285", isPrimary: true }],
    banks: [{ id: "BK-11A", bankName: "Kotak Mahindra Bank", maskedAccount: "XXXX6201", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-12",
    fullName: "Jayant Parikh Family Trust",
    entityType: "trust",
    maskedPan: "XXXXX3396M",
    panHash: "FICT-PAN-12",
    defaultDematId: "DM-12A",
    defaultBankId: "BK-12A",
    demats: [{ id: "DM-12A", broker: "ICICI Direct", maskedDemat: "IN302679-XXXX3396", isPrimary: true }],
    banks: [{ id: "BK-12A", bankName: "ICICI Bank", maskedAccount: "XXXX9110", asbaSupported: true, upiSupported: false }],
  },
  {
    id: "INV-13",
    fullName: "Kavita Deshpande",
    entityType: "individual",
    maskedPan: "XXXXX4407N",
    panHash: "FICT-PAN-13",
    defaultDematId: "DM-13A",
    defaultBankId: "BK-13A",
    demats: [{ id: "DM-13A", broker: "Groww", maskedDemat: "12088700-XXXX4407", isPrimary: true }],
    banks: [{ id: "BK-13A", bankName: "HDFC Bank", maskedAccount: "XXXX7332", asbaSupported: true, upiSupported: true }],
    eligibleShareholderIpos: ["IPO-AARAV"],
  },
  {
    id: "INV-14",
    fullName: "Lakshmi Narayanan",
    entityType: "individual",
    maskedPan: "XXXXX5518P",
    panHash: "FICT-PAN-14",
    defaultDematId: "DM-14A",
    defaultBankId: "BK-14A",
    demats: [{ id: "DM-14A", broker: "Zerodha", maskedDemat: "12081600-XXXX5518", isPrimary: true }],
    banks: [{ id: "BK-14A", bankName: "Axis Bank", maskedAccount: "XXXX8054", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-15",
    fullName: "Madhavendra Tiwari HUF",
    entityType: "huf",
    maskedPan: "XXXXX6629Q",
    panHash: "FICT-PAN-15",
    defaultDematId: "DM-15A",
    defaultBankId: "BK-15A",
    demats: [{ id: "DM-15A", broker: "Kotak Neo", maskedDemat: "IN300214-XXXX6629", isPrimary: true }],
    banks: [{ id: "BK-15A", bankName: "AU Small Finance Bank", maskedAccount: "XXXX4419", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-16",
    fullName: "Nandini Venkataraman",
    entityType: "individual",
    maskedPan: "XXXXX7730R",
    panHash: "FICT-PAN-16",
    defaultDematId: "DM-16A",
    defaultBankId: "BK-16A",
    demats: [
      { id: "DM-16A", broker: "Zerodha", maskedDemat: "12081600-XXXX7730", isPrimary: true },
      { id: "DM-16B", broker: "HDFC Securities", maskedDemat: "IN301549-XXXX2045", isPrimary: false },
    ],
    banks: [{ id: "BK-16A", bankName: "HDFC Bank", maskedAccount: "XXXX5098", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-17",
    fullName: "Omkar Patwardhan",
    entityType: "individual",
    maskedPan: "XXXXX8841S",
    panHash: "FICT-PAN-17",
    defaultDematId: "DM-17A",
    defaultBankId: "BK-17A",
    demats: [{ id: "DM-17A", broker: "Groww", maskedDemat: "12088700-XXXX8841", isPrimary: true }],
    banks: [{ id: "BK-17A", bankName: "State Bank of India", maskedAccount: "XXXX1267", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-18",
    fullName: "Pranav Gokhale Associates",
    entityType: "partnership",
    maskedPan: "XXXXX9952T",
    panHash: "FICT-PAN-18",
    defaultDematId: "DM-18A",
    defaultBankId: "BK-18A",
    demats: [{ id: "DM-18A", broker: "ICICI Direct", maskedDemat: "IN302679-XXXX9952", isPrimary: true }],
    banks: [{ id: "BK-18A", bankName: "ICICI Bank", maskedAccount: "XXXX6711", asbaSupported: true, upiSupported: false }],
  },
  {
    id: "INV-19",
    fullName: "Radhika Suryavanshi",
    entityType: "individual",
    maskedPan: "XXXXX1063U",
    panHash: "FICT-PAN-19",
    defaultDematId: "DM-19A",
    defaultBankId: "BK-19A",
    demats: [{ id: "DM-19A", broker: "Zerodha", maskedDemat: "12081600-XXXX1063", isPrimary: true }],
    banks: [{ id: "BK-19A", bankName: "Kotak Mahindra Bank", maskedAccount: "XXXX3402", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-20",
    fullName: "Raghavendra Rao",
    entityType: "individual",
    maskedPan: "XXXXX2174V",
    panHash: "FICT-PAN-20",
    defaultDematId: "DM-20A",
    defaultBankId: "BK-20A",
    demats: [{ id: "DM-20A", broker: "Angel One", maskedDemat: "12033200-XXXX2174", isPrimary: true }],
    banks: [{ id: "BK-20A", bankName: "Axis Bank", maskedAccount: "XXXX9832", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-21",
    fullName: "Shruti Bhandari",
    entityType: "individual",
    maskedPan: "XXXXX3285W",
    panHash: "FICT-PAN-21",
    defaultDematId: "DM-21A",
    defaultBankId: "BK-21A",
    demats: [{ id: "DM-21A", broker: "Zerodha", maskedDemat: "12081600-XXXX3285", isPrimary: true }],
    banks: [{ id: "BK-21A", bankName: "HDFC Bank", maskedAccount: "XXXX2491", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-22",
    fullName: "Siddharth Iyer",
    entityType: "individual",
    maskedPan: "XXXXX4396X",
    panHash: "FICT-PAN-22",
    defaultDematId: "DM-22A",
    defaultBankId: "BK-22A",
    demats: [{ id: "DM-22A", broker: "HDFC Securities", maskedDemat: "IN301549-XXXX4396", isPrimary: true }],
    banks: [{ id: "BK-22A", bankName: "HDFC Bank", maskedAccount: "XXXX7812", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-23",
    fullName: "Suhani Mahajan",
    entityType: "individual",
    maskedPan: "XXXXX5407Y",
    panHash: "FICT-PAN-23",
    defaultDematId: "DM-23A",
    defaultBankId: "BK-23A",
    demats: [{ id: "DM-23A", broker: "Groww", maskedDemat: "12088700-XXXX5407", isPrimary: true }],
    banks: [{ id: "BK-23A", bankName: "AU Small Finance Bank", maskedAccount: "XXXX6015", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-24",
    fullName: "Tanmayee Kulkarni",
    entityType: "individual",
    maskedPan: "XXXXX6518Z",
    panHash: "FICT-PAN-24",
    defaultDematId: "DM-24A",
    defaultBankId: "BK-24A",
    demats: [{ id: "DM-24A", broker: "Zerodha", maskedDemat: "12081600-XXXX6518", isPrimary: true }],
    banks: [{ id: "BK-24A", bankName: "ICICI Bank", maskedAccount: "XXXX4019", asbaSupported: true, upiSupported: true }],
  },
  {
    id: "INV-25",
    fullName: "Vikramaditya Kapoor",
    entityType: "individual",
    maskedPan: "XXXXX7629A",
    panHash: "FICT-PAN-25",
    defaultDematId: "DM-25A",
    defaultBankId: "BK-25A",
    demats: [
      { id: "DM-25A", broker: "Kotak Neo", maskedDemat: "IN300214-XXXX7629", isPrimary: true },
      { id: "DM-25B", broker: "Zerodha", maskedDemat: "12081600-XXXX9410", isPrimary: false },
    ],
    banks: [{ id: "BK-25A", bankName: "State Bank of India", maskedAccount: "XXXX8503", asbaSupported: true, upiSupported: true }],
  },
];

export const FICTIONAL_IPOS: IpoRecord[] = [
  {
    id: "IPO-AARAV",
    name: "Aarav Precision Tech Ltd",
    board: "mainboard",
    status: "open",
    openDate: "2026-12-26",
    closeDate: "2026-12-29",
    allotmentDate: "2026-12-30",
    asbaUnlockDatetime: "2026-12-31T12:00:00+05:30",
    listingDate: "2027-01-02",
    timelineSource: "RHP Timetable (NSE)",
    timelineVerifiedAt: "2026-12-26T09:30:00+05:30",
    timelineStatus: "verified",
    timelineTimezone: "Asia/Kolkata",
    lowerBandPaisa: rs(456),
    upperBandPaisa: rs(480),
    finalIssuePricePaisa: null,
    lotSize: 31,
    registrar: "Link Intime (Fictional)",
    quotas: {
      shareholder: { enabled: true, maxAmountPaisa: LAKH_2, discountPerSharePaisa: 0, combinableWithMain: true },
      employee: { enabled: true, maxAmountPaisa: LAKH_5, discountPerSharePaisa: rs(25), combinableWithMain: true },
      policyholder: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
    },
    duplicatePolicy: {
      policyId: "DUP-AARAV",
      allowReservedWithMain: true,
      allowMultipleReserved: true,
    },
  },
  {
    id: "IPO-KAVERI",
    name: "Kaveri Solar Systems Ltd",
    board: "sme",
    status: "open",
    openDate: "2026-12-26",
    closeDate: "2026-12-30",
    allotmentDate: "2026-12-31",
    asbaUnlockDatetime: "2027-01-01T12:00:00+05:30",
    listingDate: "2027-01-04",
    timelineSource: "NSE Emerge RHP",
    timelineVerifiedAt: "2026-12-26T10:00:00+05:30",
    timelineStatus: "verified",
    timelineTimezone: "Asia/Kolkata",
    lowerBandPaisa: rs(138),
    upperBandPaisa: rs(145),
    finalIssuePricePaisa: null,
    lotSize: 1000,
    registrar: "Bigshare (Fictional)",
    quotas: {
      shareholder: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
      employee: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
      policyholder: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
    },
    duplicatePolicy: {
      policyId: "DUP-KAVERI",
      allowReservedWithMain: false,
      allowMultipleReserved: false,
    },
  },
  {
    id: "IPO-MEERA",
    name: "Meera MedTech India Ltd",
    board: "mainboard",
    status: "allotment_announced",
    openDate: "2026-12-22",
    closeDate: "2026-12-24",
    allotmentDate: "2026-12-26",
    // Pre-unlock window relative to PROTOTYPE_NOW_ISO (Dec 27, 2:30 PM IST -> unlock at Dec 28, 12:00 PM IST)
    asbaUnlockDatetime: "2026-12-28T12:00:00+05:30",
    listingDate: "2026-12-30",
    timelineSource: "KFinTech Official Notice",
    timelineVerifiedAt: "2026-12-26T21:15:00+05:30",
    timelineStatus: "verified",
    timelineTimezone: "Asia/Kolkata",
    lowerBandPaisa: rs(305),
    upperBandPaisa: rs(320),
    finalIssuePricePaisa: rs(320),
    lotSize: 46,
    registrar: "KFinTech (Fictional)",
    quotas: {
      shareholder: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
      employee: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
      policyholder: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
    },
    duplicatePolicy: {
      policyId: "DUP-MEERA",
      allowReservedWithMain: true,
      allowMultipleReserved: false,
    },
  },
  {
    id: "IPO-VARDHMAN",
    name: "Vardhman Logistics Ltd",
    board: "mainboard",
    status: "post_unlock",
    openDate: "2026-12-18",
    closeDate: "2026-12-22",
    allotmentDate: "2026-12-24",
    // Post-unlock window relative to PROTOTYPE_NOW_ISO (Dec 27, 2:30 PM IST -> unlocked Dec 26, 12:00 PM IST)
    asbaUnlockDatetime: "2026-12-26T12:00:00+05:30",
    listingDate: "2026-12-29",
    timelineSource: "RHP + Registrar Circular",
    timelineVerifiedAt: "2026-12-24T22:00:00+05:30",
    timelineStatus: "verified",
    timelineTimezone: "Asia/Kolkata",
    lowerBandPaisa: rs(240),
    upperBandPaisa: rs(250),
    finalIssuePricePaisa: rs(250),
    lotSize: 60,
    registrar: "Link Intime (Fictional)",
    quotas: {
      shareholder: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
      employee: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
      policyholder: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
    },
    duplicatePolicy: {
      policyId: "DUP-VARDHMAN",
      allowReservedWithMain: true,
      allowMultipleReserved: false,
    },
  },
  {
    id: "IPO-NARMADA",
    name: "Narmada Specialty Foods Ltd",
    board: "mainboard",
    status: "closed",
    openDate: "2026-12-08",
    closeDate: "2026-12-10",
    allotmentDate: "2026-12-11",
    asbaUnlockDatetime: "2026-12-12T12:00:00+05:30",
    listingDate: "2026-12-15",
    timelineSource: "BSE / NSE Final Basis",
    timelineVerifiedAt: "2026-12-11T21:00:00+05:30",
    timelineStatus: "verified",
    timelineTimezone: "Asia/Kolkata",
    lowerBandPaisa: rs(180),
    upperBandPaisa: rs(200),
    finalIssuePricePaisa: rs(190), // Final price below upper band!
    finalPriceOverrideNote: "Discovered price ₹190 vs ₹200 upper band",
    lotSize: 75,
    registrar: "KFinTech (Fictional)",
    quotas: {
      shareholder: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
      employee: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
      policyholder: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
    },
    duplicatePolicy: {
      policyId: "DUP-NARMADA",
      allowReservedWithMain: true,
      allowMultipleReserved: false,
    },
  },
];

export function createSeededEngine(): CapitalLedgerEngine {
  const engine = new CapitalLedgerEngine();
  for (const inv of FICTIONAL_INVESTORS) engine.addInvestor(inv);
  for (const ipo of FICTIONAL_IPOS) engine.addIpo(ipo);

  // -------------------------------------------------------------------------
  // IPO 1: Aarav Precision Tech Ltd (Open now — planned + confirmed blocked + multi-category)
  // -------------------------------------------------------------------------
  const aarav1 = engine.createApplication({
    applicationId: "APP-ARV-01",
    ipoId: "IPO-AARAV",
    investorId: "INV-01",
    dematId: "DM-01A",
    bankId: "BK-01A",
    category: "retail",
    lots: 1,
    timestamp: "2026-12-26T11:00:00+05:30",
    submitted: true,
  });
  engine.appendCapitalEvent({
    idempotencyKey: "blk-arv-01",
    applicationId: aarav1.id,
    type: "BLOCK_CONFIRMED",
    amountPaisa: aarav1.snapshot.appliedAmountPaisa,
    bankTransactionDate: "2026-12-26",
    serverReceivedAt: "2026-12-26T11:10:00+05:30",
    evidenceReference: "UPI-MND-4410",
  });

  // Same PAN multi-category: Shareholder + Employee (with ₹25 discount!)
  const aarav1Sh = engine.createApplication({
    applicationId: "APP-ARV-01SH",
    ipoId: "IPO-AARAV",
    investorId: "INV-01",
    dematId: "DM-01A",
    bankId: "BK-01A",
    category: "shareholder",
    lots: 2,
    timestamp: "2026-12-26T11:05:00+05:30",
    submitted: true,
  });
  engine.appendCapitalEvent({
    idempotencyKey: "blk-arv-01sh",
    applicationId: aarav1Sh.id,
    type: "BLOCK_CONFIRMED",
    amountPaisa: aarav1Sh.snapshot.appliedAmountPaisa,
    bankTransactionDate: "2026-12-26",
    serverReceivedAt: "2026-12-26T11:12:00+05:30",
    evidenceReference: "UPI-MND-4411",
  });

  const aarav1Emp = engine.createApplication({
    applicationId: "APP-ARV-01EMP",
    ipoId: "IPO-AARAV",
    investorId: "INV-01",
    dematId: "DM-01A",
    bankId: "BK-01A",
    category: "employee",
    lots: 3,
    timestamp: "2026-12-26T11:08:00+05:30",
    submitted: false,
  });
  engine.appendCapitalEvent({
    idempotencyKey: "pln-arv-01emp",
    applicationId: aarav1Emp.id,
    type: "PLAN_CONFIRMED",
    amountPaisa: aarav1Emp.snapshot.appliedAmountPaisa,
    bankTransactionDate: "2026-12-26",
    serverReceivedAt: "2026-12-26T11:08:00+05:30",
  });

  const aarav2 = engine.createApplication({
    applicationId: "APP-ARV-02",
    ipoId: "IPO-AARAV",
    investorId: "INV-02",
    dematId: "DM-02A",
    bankId: "BK-02A",
    category: "snii",
    lots: 14,
    timestamp: "2026-12-26T12:00:00+05:30",
    submitted: true,
  });
  engine.appendCapitalEvent({
    idempotencyKey: "blk-arv-02",
    applicationId: aarav2.id,
    type: "BLOCK_CONFIRMED",
    amountPaisa: aarav2.snapshot.appliedAmountPaisa,
    bankTransactionDate: "2026-12-26",
    serverReceivedAt: "2026-12-26T12:05:00+05:30",
    evidenceReference: "ASBA-ICICI-7712",
  });

  // -------------------------------------------------------------------------
  // IPO 2: Kaveri Solar Systems Ltd (SME Open — June 2025 2-lot rule)
  // -------------------------------------------------------------------------
  const kav1 = engine.createApplication({
    applicationId: "APP-KAV-01",
    ipoId: "IPO-KAVERI",
    investorId: "INV-06",
    dematId: "DM-06A",
    bankId: "BK-06A",
    category: "sme_individual",
    lots: 2,
    timestamp: "2026-12-26T13:00:00+05:30",
    submitted: true,
  });
  engine.appendCapitalEvent({
    idempotencyKey: "blk-kav-01",
    applicationId: kav1.id,
    type: "BLOCK_CONFIRMED",
    amountPaisa: kav1.snapshot.appliedAmountPaisa,
    bankTransactionDate: "2026-12-26",
    serverReceivedAt: "2026-12-26T13:10:00+05:30",
    evidenceReference: "ASBA-AU-9910",
  });

  // -------------------------------------------------------------------------
  // IPO 3: Meera MedTech India Ltd (Allotment Announced, PRE-unlock window)
  // Mix of Allotted, Partial, Not Allotted, Verification Required, Error/Unavailable
  // -------------------------------------------------------------------------
  const meeraSpecs: Array<{
    invIdx: number;
    category: "retail" | "snii";
    lots: number;
    status: "allotted" | "partial" | "not_allotted" | "verification_required" | "error_unavailable";
    shares: number;
    note?: string;
    errorClass?: string;
  }> = [
    { invIdx: 0, category: "retail", lots: 1, status: "allotted", shares: 46 },
    { invIdx: 1, category: "snii", lots: 14, status: "partial", shares: 46 },
    { invIdx: 2, category: "retail", lots: 1, status: "not_allotted", shares: 0 },
    { invIdx: 3, category: "retail", lots: 2, status: "verification_required", shares: 0, errorClass: "captcha_required", note: "Registrar CAPTCHA required" },
    { invIdx: 4, category: "retail", lots: 1, status: "error_unavailable", shares: 0, errorClass: "http_503", note: "Registrar returned HTTP 503" },
    { invIdx: 5, category: "retail", lots: 1, status: "not_allotted", shares: 0 },
  ];

  for (const spec of meeraSpecs) {
    const inv = FICTIONAL_INVESTORS[spec.invIdx];
    const app = engine.createApplication({
      applicationId: `APP-MRA-0${spec.invIdx + 1}`,
      ipoId: "IPO-MEERA",
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: spec.category,
      lots: spec.lots,
      timestamp: "2026-12-23T14:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: `blk-${app.id}`,
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: app.snapshot.appliedAmountPaisa,
      bankTransactionDate: "2026-12-23",
      serverReceivedAt: "2026-12-23T14:15:00+05:30",
      evidenceReference: `ASBA-${app.id}`,
    });
    engine.recordAllotmentCheck({
      applicationId: app.id,
      checkedAt: "2026-12-26T21:30:00+05:30",
      bankDate: "2026-12-26",
      status: spec.status,
      allottedShares: spec.shares,
      provenance: spec.status === "error_unavailable" ? "worker_error" : "registrar_verified",
      errorClass: spec.errorClass,
      rawNote: spec.note,
      idempotencyKey: `seed-allot-chk-${app.id}-1`,
    });
  }

  // -------------------------------------------------------------------------
  // IPO 4: Vardhman Logistics Ltd (Post-Unlock Auto-Settled — 24 accounts!)
  // 20 auto-settled via timeline, 2 bank-verified, 1 flagged bank delay on HDFC, 1 partial debit mismatch
  // -------------------------------------------------------------------------
  for (let i = 0; i < 24; i++) {
    const inv = FICTIONAL_INVESTORS[i];
    const isNonIndividual = inv.entityType === "trust" || inv.entityType === "partnership";
    const category = isNonIndividual || i === 1 || i === 23 ? "snii" : "retail";
    const lots = category === "snii" ? 14 : 1;
    const app = engine.createApplication({
      applicationId: `APP-VRD-${String(i + 1).padStart(2, "0")}`,
      ipoId: "IPO-VARDHMAN",
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category,
      lots,
      timestamp: "2026-12-19T11:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: `blk-${app.id}`,
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: app.snapshot.appliedAmountPaisa,
      bankTransactionDate: "2026-12-19",
      serverReceivedAt: "2026-12-19T11:10:00+05:30",
      evidenceReference: `ASBA-${app.id}`,
    });

    // Allotment mix:
    // i=0, 6, 12, 20 -> allotted (1 lot = 60 shares)
    // i=1, 23 -> partial (sNII 14 lots applied, 1 lot = 60 shares allotted)
    // others -> not_allotted
    const isAllotted = i === 0 || i === 6 || i === 12 || i === 20;
    const isPartial = i === 1 || i === 23;
    const status = isAllotted ? "allotted" : isPartial ? "partial" : "not_allotted";
    const shares = isAllotted || isPartial ? 60 : 0;

    engine.recordAllotmentCheck({
      applicationId: app.id,
      checkedAt: "2026-12-24T22:10:00+05:30",
      bankDate: "2026-12-24",
      status,
      allottedShares: shares,
      provenance: "registrar_verified",
      idempotencyKey: `seed-allot-chk-${app.id}-1`,
    });

    // 2 bank-verified (i=0 allotted debit confirmed; i=2 not_allotted release confirmed)
    if (i === 0) {
      engine.appendCapitalEvent({
        idempotencyKey: `deb-${app.id}`,
        applicationId: app.id,
        type: "ALLOTMENT_DEBIT_CONFIRMED",
        amountPaisa: rs(15_000),
        bankTransactionDate: "2026-12-26",
        serverReceivedAt: "2026-12-26T10:05:00+05:30",
        evidenceReference: "HDFC-SMS-9081",
      });
    } else if (i === 2) {
      engine.appendCapitalEvent({
        idempotencyKey: `rel-${app.id}`,
        applicationId: app.id,
        type: "RELEASE_CONFIRMED",
        amountPaisa: rs(15_000),
        bankTransactionDate: "2026-12-26",
        serverReceivedAt: "2026-12-26T10:15:00+05:30",
        evidenceReference: "SBI-ASBA-REL-332",
      });
    } else if (i === 4) {
      // 1 flagged bank delay on HDFC Bank (Bharati Nair, HDFC Bank)
      engine.appendCapitalEvent({
        idempotencyKey: `exc-${app.id}`,
        applicationId: app.id,
        type: "BANK_EXCEPTION_FLAGGED",
        amountPaisa: 0,
        bankTransactionDate: "2026-12-26",
        serverReceivedAt: "2026-12-26T16:00:00+05:30",
        exceptionLeg: "release",
        exceptionReason: "HDFC Bank ASBA hold still showing active in netbanking",
      });
    } else if (i === 23) {
      // 1 partial debit mismatch (expected ₹15,000, bank debited ₹16,500)
      engine.appendCapitalEvent({
        idempotencyKey: `deb-mis-${app.id}`,
        applicationId: app.id,
        type: "ALLOTMENT_DEBIT_CONFIRMED",
        amountPaisa: rs(16_500),
        bankTransactionDate: "2026-12-26",
        serverReceivedAt: "2026-12-26T11:30:00+05:30",
        evidenceReference: "ICICI-SMS-5541",
        note: "Bank debited ₹16,500 instead of expected ₹15,000",
      });
    }
    // Remaining 20 accounts are automatically Timeline Auto-Settled after 2026-12-26T12:00:00+05:30!
  }

  // -------------------------------------------------------------------------
  // IPO 5: Narmada Specialty Foods Ltd (Closed / Settled history, final ₹190 < ₹200 upper band)
  // -------------------------------------------------------------------------
  const nar1 = engine.createApplication({
    applicationId: "APP-NRM-01",
    ipoId: "IPO-NARMADA",
    investorId: "INV-01",
    dematId: "DM-01A",
    bankId: "BK-01A",
    category: "retail",
    lots: 1,
    timestamp: "2026-12-09T11:00:00+05:30",
    submitted: true,
  });
  engine.appendCapitalEvent({
    idempotencyKey: "blk-nrm-01",
    applicationId: nar1.id,
    type: "BLOCK_CONFIRMED",
    amountPaisa: rs(15_000), // 75 * ₹200 upper band
    bankTransactionDate: "2026-12-09",
    serverReceivedAt: "2026-12-09T11:05:00+05:30",
    evidenceReference: "UPI-NRM-01",
  });
  engine.recordAllotmentCheck({
    applicationId: nar1.id,
    checkedAt: "2026-12-11T21:10:00+05:30",
    bankDate: "2026-12-11",
    status: "allotted",
    allottedShares: 75,
    provenance: "registrar_verified",
    idempotencyKey: `seed-allot-chk-${nar1.id}-1`,
  });
  engine.appendCapitalEvent({
    idempotencyKey: "deb-nrm-01",
    applicationId: nar1.id,
    type: "ALLOTMENT_DEBIT_CONFIRMED",
    amountPaisa: rs(14_250), // 75 * ₹190 final price
    bankTransactionDate: "2026-12-12",
    serverReceivedAt: "2026-12-12T10:00:00+05:30",
    evidenceReference: "HDFC-DEBIT-NRM01",
  });
  engine.appendCapitalEvent({
    idempotencyKey: "rel-nrm-01",
    applicationId: nar1.id,
    type: "RELEASE_CONFIRMED",
    amountPaisa: rs(750), // Excess ₹10/share * 75 shares released
    bankTransactionDate: "2026-12-12",
    serverReceivedAt: "2026-12-12T10:05:00+05:30",
    evidenceReference: "HDFC-REL-NRM01",
  });

  return engine;
}

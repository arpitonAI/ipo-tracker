import { describe, expect, it } from "vitest";
import { CapitalLedgerEngine } from "./ledger";
import type { EngineStateSnapshot } from "./types";
import { buildCloudVaultDocument, decryptCloudVaultDocument } from "../services/firebaseSync";
import { effectiveDefaultBankId, effectiveDefaultDematId } from "./investorRows";

// Frozen synthetic snapshot exported by the deployed 86e3c1f8 build.
const FROZEN_86E3C1F8 = [
  "{\n  \"schema\": \"ipo-tracker-prototype-state-v1\",\n  \"ipos\": [\n    {\n      \"id\": \"IPO-OPEN\",\n      \"name\": \"Open Synthetic IPO\",\n      \"board\": \"mainboard\",\n      \"status\": \"open\",\n",
  "      \"openDate\": \"2026-12-30\",\n      \"closeDate\": \"2027-01-05\",\n      \"allotmentDate\": \"2026-12-30\",\n      \"asbaUnlockDatetime\": \"2026-12-31T10:00:00+05:30\",\n",
  "      \"listingDate\": \"2027-01-02\",\n      \"timelineSource\": \"synthetic\",\n      \"timelineVerifiedAt\": \"2027-01-01T10:00:00+05:30\",\n      \"timelineStatus\": \"estimated\",\n",
  "      \"timelineTimezone\": \"Asia/Kolkata\",\n      \"timelineVersion\": 1,\n      \"lowerBandPaisa\": 9500,\n      \"upperBandPaisa\": 10000,\n      \"finalIssuePricePaisa\": null,\n",
  "      \"lotSize\": 10,\n      \"registrar\": \"Synthetic Registrar\",\n      \"quotas\": {\n        \"shareholder\": {\n          \"enabled\": false,\n          \"maxAmountPaisa\": 20000000,\n",
  "          \"discountPerSharePaisa\": 0,\n          \"combinableWithMain\": true\n        },\n        \"employee\": {\n          \"enabled\": false,\n          \"maxAmountPaisa\": 50000000,\n",
  "          \"discountPerSharePaisa\": 0,\n          \"combinableWithMain\": true\n        },\n        \"policyholder\": {\n          \"enabled\": false,\n          \"maxAmountPaisa\": 20000000,\n",
  "          \"discountPerSharePaisa\": 0,\n          \"combinableWithMain\": true\n        }\n      },\n      \"duplicatePolicy\": {\n        \"policyId\": \"SEBI-STD-V1\",\n",
  "        \"allowReservedWithMain\": true,\n        \"allowMultipleReserved\": true\n      }\n    },\n    {\n      \"id\": \"IPO-OLD1\",\n      \"name\": \"Closed Synthetic Alpha\",\n",
  "      \"board\": \"mainboard\",\n      \"status\": \"closed\",\n      \"openDate\": \"2026-12-01\",\n      \"closeDate\": \"2026-12-03\",\n      \"allotmentDate\": \"2026-12-30\",\n",
  "      \"asbaUnlockDatetime\": \"2026-12-31T10:00:00+05:30\",\n      \"listingDate\": \"2027-01-02\",\n      \"timelineSource\": \"synthetic\",\n",
  "      \"timelineVerifiedAt\": \"2027-01-01T10:00:00+05:30\",\n      \"timelineStatus\": \"estimated\",\n      \"timelineTimezone\": \"Asia/Kolkata\",\n      \"timelineVersion\": 1,\n",
  "      \"lowerBandPaisa\": 9500,\n      \"upperBandPaisa\": 10000,\n      \"finalIssuePricePaisa\": null,\n      \"lotSize\": 10,\n      \"registrar\": \"Synthetic Registrar\",\n      \"quotas\": {\n",
  "        \"shareholder\": {\n          \"enabled\": false,\n          \"maxAmountPaisa\": 20000000,\n          \"discountPerSharePaisa\": 0,\n          \"combinableWithMain\": true\n        },\n",
  "        \"employee\": {\n          \"enabled\": false,\n          \"maxAmountPaisa\": 50000000,\n          \"discountPerSharePaisa\": 0,\n          \"combinableWithMain\": true\n        },\n",
  "        \"policyholder\": {\n          \"enabled\": false,\n          \"maxAmountPaisa\": 20000000,\n          \"discountPerSharePaisa\": 0,\n          \"combinableWithMain\": true\n        }\n",
  "      },\n      \"duplicatePolicy\": {\n        \"policyId\": \"SEBI-STD-V1\",\n        \"allowReservedWithMain\": true,\n        \"allowMultipleReserved\": true\n      }\n    },\n    {\n",
  "      \"id\": \"IPO-OLD2\",\n      \"name\": \"Closed Synthetic Beta\",\n      \"board\": \"mainboard\",\n      \"status\": \"closed\",\n      \"openDate\": \"2026-11-01\",\n",
  "      \"closeDate\": \"2026-11-03\",\n      \"allotmentDate\": \"2026-12-30\",\n      \"asbaUnlockDatetime\": \"2026-12-31T10:00:00+05:30\",\n      \"listingDate\": \"2027-01-02\",\n",
  "      \"timelineSource\": \"synthetic\",\n      \"timelineVerifiedAt\": \"2027-01-01T10:00:00+05:30\",\n      \"timelineStatus\": \"estimated\",\n      \"timelineTimezone\": \"Asia/Kolkata\",\n",
  "      \"timelineVersion\": 1,\n      \"lowerBandPaisa\": 9500,\n      \"upperBandPaisa\": 10000,\n      \"finalIssuePricePaisa\": null,\n      \"lotSize\": 10,\n",
  "      \"registrar\": \"Synthetic Registrar\",\n      \"quotas\": {\n        \"shareholder\": {\n          \"enabled\": false,\n          \"maxAmountPaisa\": 20000000,\n",
  "          \"discountPerSharePaisa\": 0,\n          \"combinableWithMain\": true\n        },\n        \"employee\": {\n          \"enabled\": false,\n          \"maxAmountPaisa\": 50000000,\n",
  "          \"discountPerSharePaisa\": 0,\n          \"combinableWithMain\": true\n        },\n        \"policyholder\": {\n          \"enabled\": false,\n          \"maxAmountPaisa\": 20000000,\n",
  "          \"discountPerSharePaisa\": 0,\n          \"combinableWithMain\": true\n        }\n      },\n      \"duplicatePolicy\": {\n        \"policyId\": \"SEBI-STD-V1\",\n",
  "        \"allowReservedWithMain\": true,\n        \"allowMultipleReserved\": true\n      }\n    },\n    {\n      \"id\": \"IPO-OLD3\",\n      \"name\": \"Closed Synthetic Gamma\",\n",
  "      \"board\": \"mainboard\",\n      \"status\": \"closed\",\n      \"openDate\": \"2026-10-01\",\n      \"closeDate\": \"2026-10-03\",\n      \"allotmentDate\": \"2026-12-30\",\n",
  "      \"asbaUnlockDatetime\": \"2026-12-31T10:00:00+05:30\",\n      \"listingDate\": \"2027-01-02\",\n      \"timelineSource\": \"synthetic\",\n",
  "      \"timelineVerifiedAt\": \"2027-01-01T10:00:00+05:30\",\n      \"timelineStatus\": \"estimated\",\n      \"timelineTimezone\": \"Asia/Kolkata\",\n      \"timelineVersion\": 1,\n",
  "      \"lowerBandPaisa\": 9500,\n      \"upperBandPaisa\": 10000,\n      \"finalIssuePricePaisa\": null,\n      \"lotSize\": 10,\n      \"registrar\": \"Synthetic Registrar\",\n      \"quotas\": {\n",
  "        \"shareholder\": {\n          \"enabled\": false,\n          \"maxAmountPaisa\": 20000000,\n          \"discountPerSharePaisa\": 0,\n          \"combinableWithMain\": true\n        },\n",
  "        \"employee\": {\n          \"enabled\": false,\n          \"maxAmountPaisa\": 50000000,\n          \"discountPerSharePaisa\": 0,\n          \"combinableWithMain\": true\n        },\n",
  "        \"policyholder\": {\n          \"enabled\": false,\n          \"maxAmountPaisa\": 20000000,\n          \"discountPerSharePaisa\": 0,\n          \"combinableWithMain\": true\n        }\n",
  "      },\n      \"duplicatePolicy\": {\n        \"policyId\": \"SEBI-STD-V1\",\n        \"allowReservedWithMain\": true,\n        \"allowMultipleReserved\": true\n      }\n    }\n  ],\n",
  "  \"investors\": [\n    {\n      \"entityType\": \"individual\",\n      \"maskedPan\": \"XXXXXXXXXX\",\n      \"panHash\": \"no-pan-INV-SEED-A\",\n      \"id\": \"INV-SEED-A\",\n",
  "      \"fullName\": \"Advika Test\",\n      \"demats\": [\n        {\n          \"id\": \"DM-A2\",\n          \"broker\": \"Primary Broker\",\n          \"maskedDemat\": \"DP-XXXXXXXX\",\n",
  "          \"isPrimary\": true\n        },\n        {\n          \"id\": \"DM-A1\",\n          \"broker\": \"Zerodha\",\n          \"maskedDemat\": \"DP-XXXX0414\",\n          \"isPrimary\": false\n",
  "        }\n      ],\n      \"banks\": [\n        {\n          \"id\": \"BK-A2\",\n          \"bankName\": \"Primary Bank\",\n          \"maskedAccount\": \"XXXXXXXX\",\n          \"asbaSupported\": true,\n",
  "          \"upiSupported\": true\n        },\n        {\n          \"id\": \"BK-A1\",\n          \"bankName\": \"HDFC Bank\",\n          \"maskedAccount\": \"XXXX4102\",\n",
  "          \"asbaSupported\": true,\n          \"upiSupported\": true\n        }\n      ],\n      \"defaultDematId\": \"DM-A2\",\n      \"defaultBankId\": \"BK-A2\"\n    },\n    {\n",
  "      \"entityType\": \"individual\",\n      \"maskedPan\": \"XXXXXXXXXX\",\n      \"panHash\": \"no-pan-INV-SEED-B\",\n      \"id\": \"INV-SEED-B\",\n      \"fullName\": \"Bhavna Test\",\n",
  "      \"demats\": [\n        {\n          \"id\": \"DM-B1\",\n          \"broker\": \"Groww\",\n          \"maskedDemat\": \"DP-XXXX2198\",\n          \"isPrimary\": true\n        },\n        {\n",
  "          \"id\": \"DM-B2\",\n          \"broker\": \"Upstox\",\n          \"maskedDemat\": \"DP-XXXX7777\",\n          \"isPrimary\": false\n        }\n      ],\n      \"banks\": [\n        {\n",
  "          \"id\": \"BK-B1\",\n          \"bankName\": \"ICICI Bank\",\n          \"maskedAccount\": \"XXXX8321\",\n          \"asbaSupported\": true,\n          \"upiSupported\": true\n        }\n",
  "      ],\n      \"defaultDematId\": \"DM-B1\",\n      \"defaultBankId\": \"BK-B1\"\n    },\n    {\n      \"entityType\": \"individual\",\n      \"maskedPan\": \"XXXXXXXXXX\",\n",
  "      \"panHash\": \"no-pan-INV-SEED-C\",\n      \"id\": \"INV-SEED-C\",\n      \"fullName\": \"Charu Test\",\n      \"demats\": [\n        {\n          \"id\": \"DM-C1\",\n",
  "          \"broker\": \"Angel One\",\n          \"maskedDemat\": \"DP-XXXX3301\",\n          \"isPrimary\": true\n        }\n      ],\n      \"banks\": [\n        {\n          \"id\": \"BK-C1\",\n",
  "          \"bankName\": \"Axis Bank\",\n          \"maskedAccount\": \"XXXX5555\",\n          \"asbaSupported\": true,\n          \"upiSupported\": true\n        }\n      ],\n",
  "      \"defaultDematId\": \"DM-C1\",\n      \"defaultBankId\": \"BK-C1\"\n    },\n    {\n      \"entityType\": \"individual\",\n      \"maskedPan\": \"XXXXXXXXXX\",\n",
  "      \"panHash\": \"no-pan-INV-SEED-D\",\n      \"id\": \"INV-SEED-D\",\n      \"fullName\": \"Deepa Test\",\n      \"demats\": [\n        {\n          \"id\": \"DM-D1\",\n          \"broker\": \"Zerodha\",\n",
  "          \"maskedDemat\": \"DP-XXXX0414\",\n          \"isPrimary\": true\n        },\n        {\n          \"id\": \"DM-D2\",\n          \"broker\": \"Kotak Neo\",\n",
  "          \"maskedDemat\": \"DP-XXXXXXXX\",\n          \"isPrimary\": false\n        }\n      ],\n      \"banks\": [\n        {\n          \"id\": \"BK-D1\",\n          \"bankName\": \"HDFC Bank\",\n",
  "          \"maskedAccount\": \"XXXX4102\",\n          \"asbaSupported\": true,\n          \"upiSupported\": true\n        },\n        {\n          \"id\": \"BK-D2\",\n",
  "          \"bankName\": \"Kotak Bank\",\n          \"maskedAccount\": \"XXXXXXXX\",\n          \"asbaSupported\": true,\n          \"upiSupported\": true\n        }\n      ],\n",
  "      \"defaultDematId\": \"DM-D1\",\n      \"defaultBankId\": \"BK-D1\"\n    },\n    {\n      \"entityType\": \"individual\",\n      \"maskedPan\": \"XXXXX0003X\",\n",
  "      \"panHash\": \"v1-pan-2c8644d9bb825ed75b5d7950c41fe30d8d76acded2787f8f636281ea60ad0c1b\",\n      \"id\": \"INV-SEED-L\",\n      \"fullName\": \"Legacy Test\",\n      \"demats\": [\n        {\n",
  "          \"id\": \"DM-L1\",\n          \"broker\": \"Groww\",\n          \"maskedDemat\": \"DP-XXXX1212\",\n          \"isPrimary\": true\n        }\n      ],\n      \"banks\": [\n        {\n",
  "          \"id\": \"BK-L1\",\n          \"bankName\": \"SBI\",\n          \"maskedAccount\": \"XXXX3434\",\n          \"asbaSupported\": true,\n          \"upiSupported\": true\n        }\n      ],\n",
  "      \"defaultDematId\": \"DM-L1\",\n      \"defaultBankId\": \"BK-L1\"\n    },\n    {\n      \"entityType\": \"individual\",\n      \"maskedPan\": \"XXXXXXXXXX\",\n      \"id\": \"INV-R\",\n",
  "      \"fullName\": \"Ref Blank Test\",\n      \"panHash\": \"no-pan-r\",\n      \"demats\": [\n        {\n          \"id\": \"DM-R1\",\n          \"broker\": \"Primary Broker\",\n",
  "          \"maskedDemat\": \"DP-XXXXXXXX\",\n          \"isPrimary\": true\n        }\n      ],\n      \"banks\": [\n        {\n          \"id\": \"BK-R1\",\n          \"bankName\": \"Primary Bank\",\n",
  "          \"maskedAccount\": \"XXXXXXXX\",\n          \"asbaSupported\": true,\n          \"upiSupported\": true\n        }\n      ],\n      \"defaultDematId\": \"DM-R1\",\n",
  "      \"defaultBankId\": \"BK-R1\"\n    },\n    {\n      \"entityType\": \"individual\",\n      \"maskedPan\": \"XXXXXXXXXX\",\n      \"id\": \"INV-U\",\n      \"fullName\": \"Unnamed Broker Test\",\n",
  "      \"panHash\": \"no-pan-u\",\n      \"demats\": [\n        {\n          \"id\": \"DM-U1\",\n          \"broker\": \"Primary Broker\",\n          \"maskedDemat\": \"DP-XXXX5678\",\n",
  "          \"isPrimary\": true\n        }\n      ],\n      \"banks\": [\n        {\n          \"id\": \"BK-U1\",\n          \"bankName\": \"Primary Bank\",\n          \"maskedAccount\": \"XXXX9999\",\n",
  "          \"asbaSupported\": true,\n          \"upiSupported\": true\n        }\n      ],\n      \"defaultDematId\": \"DM-U1\",\n      \"defaultBankId\": \"BK-U1\"\n    },\n    {\n",
  "      \"entityType\": \"individual\",\n      \"maskedPan\": \"XXXXXXXXXX\",\n      \"id\": \"INV-G\",\n      \"fullName\": \"Legacy Rows Test\",\n      \"panHash\": \"no-pan-g\",\n      \"demats\": [\n",
  "        {\n          \"id\": \"DM-G1\",\n          \"broker\": \"Zerodha\",\n          \"maskedDemat\": \"DP-XXXX0414\",\n          \"isPrimary\": true\n        },\n        {\n          \"id\": \"DM-G2\",\n",
  "          \"broker\": \"Primary Broker\",\n          \"maskedDemat\": \"DP-XXXXXXXX\",\n          \"isPrimary\": false\n        }\n      ],\n      \"banks\": [\n        {\n          \"id\": \"BK-G1\",\n",
  "          \"bankName\": \"HDFC Bank\",\n          \"maskedAccount\": \"XXXX4102\",\n          \"asbaSupported\": true,\n          \"upiSupported\": true\n        },\n        {\n",
  "          \"id\": \"BK-G2\",\n          \"bankName\": \"Primary Bank\",\n          \"maskedAccount\": \"legacyseed@okbank\",\n          \"asbaSupported\": true,\n          \"upiSupported\": true\n",
  "        }\n      ],\n      \"defaultDematId\": \"DM-G1\",\n      \"defaultBankId\": \"BK-G1\"\n    }\n  ],\n  \"applications\": [\n    {\n      \"id\": \"APP-C1\",\n      \"ipoId\": \"IPO-OPEN\",\n",
  "      \"investorId\": \"INV-SEED-C\",\n      \"dematId\": \"DM-C1\",\n      \"bankId\": \"BK-C1\",\n      \"category\": \"retail\",\n      \"lots\": 1,\n      \"revision\": 1,\n      \"submitted\": true,\n",
  "      \"snapshot\": {\n        \"applicationId\": \"APP-C1\",\n        \"ipoId\": \"IPO-OPEN\",\n        \"ipoName\": \"Open Synthetic IPO\",\n        \"board\": \"mainboard\",\n",
  "        \"ruleProfileId\": \"MAINBOARD_ACTIVE\",\n        \"ruleProfileVersion\": 1,\n        \"investorId\": \"INV-SEED-C\",\n        \"investorFullName\": \"Charu Test\",\n",
  "        \"entityType\": \"individual\",\n        \"panHash\": \"no-pan-INV-SEED-C\",\n        \"maskedPan\": \"XXXXXXXXXX\",\n        \"dematId\": \"DM-C1\",\n        \"maskedDemat\": \"DP-XXXX3301\",\n",
  "        \"bankId\": \"BK-C1\",\n        \"bankName\": \"Axis Bank\",\n        \"maskedBankAccount\": \"XXXX5555\",\n        \"category\": \"retail\",\n        \"lots\": 1,\n        \"sharesApplied\": 10,\n",
  "        \"bidPricePerSharePaisa\": 10000,\n        \"discountPerSharePaisa\": 0,\n        \"netBidPricePerSharePaisa\": 10000,\n        \"appliedAmountPaisa\": 100000,\n",
  "        \"submittedAt\": \"2027-01-01T10:00:00+05:30\"\n      },\n      \"allotmentStatus\": \"not_checked\",\n      \"allottedShares\": 0\n    },\n    {\n      \"id\": \"APP-B1\",\n",
  "      \"ipoId\": \"IPO-OPEN\",\n      \"investorId\": \"INV-SEED-B\",\n      \"dematId\": \"DM-B1\",\n      \"bankId\": \"BK-B1\",\n      \"category\": \"retail\",\n      \"lots\": 1,\n      \"revision\": 1,\n",
  "      \"submitted\": true,\n      \"snapshot\": {\n        \"applicationId\": \"APP-B1\",\n        \"ipoId\": \"IPO-OPEN\",\n        \"ipoName\": \"Open Synthetic IPO\",\n        \"board\": \"mainboard\",\n",
  "        \"ruleProfileId\": \"MAINBOARD_ACTIVE\",\n        \"ruleProfileVersion\": 1,\n        \"investorId\": \"INV-SEED-B\",\n        \"investorFullName\": \"Bhavna Test\",\n",
  "        \"entityType\": \"individual\",\n        \"panHash\": \"no-pan-INV-SEED-B\",\n        \"maskedPan\": \"XXXXXXXXXX\",\n        \"dematId\": \"DM-B1\",\n        \"maskedDemat\": \"DP-XXXX2198\",\n",
  "        \"bankId\": \"BK-B1\",\n        \"bankName\": \"ICICI Bank\",\n        \"maskedBankAccount\": \"XXXX8321\",\n        \"category\": \"retail\",\n        \"lots\": 1,\n        \"sharesApplied\": 10,\n",
  "        \"bidPricePerSharePaisa\": 10000,\n        \"discountPerSharePaisa\": 0,\n        \"netBidPricePerSharePaisa\": 10000,\n        \"appliedAmountPaisa\": 100000,\n",
  "        \"submittedAt\": \"2027-01-01T10:00:00+05:30\"\n      },\n      \"allotmentStatus\": \"not_allotted\",\n      \"allottedShares\": 0,\n      \"latestCheckStatus\": \"not_allotted\",\n",
  "      \"allotmentCheckId\": \"CHK-0004\",\n      \"allotmentProvenance\": \"manual_confirmed\",\n      \"hasUnresolvedLatestCheck\": false\n    },\n    {\n      \"id\": \"APP-D1\",\n",
  "      \"ipoId\": \"IPO-OPEN\",\n      \"investorId\": \"INV-SEED-D\",\n      \"dematId\": \"DM-D1\",\n      \"bankId\": \"BK-D1\",\n      \"category\": \"retail\",\n      \"lots\": 1,\n      \"revision\": 1,\n",
  "      \"submitted\": true,\n      \"snapshot\": {\n        \"applicationId\": \"APP-D1\",\n        \"ipoId\": \"IPO-OPEN\",\n        \"ipoName\": \"Open Synthetic IPO\",\n        \"board\": \"mainboard\",\n",
  "        \"ruleProfileId\": \"MAINBOARD_ACTIVE\",\n        \"ruleProfileVersion\": 1,\n        \"investorId\": \"INV-SEED-D\",\n        \"investorFullName\": \"Deepa Test\",\n",
  "        \"entityType\": \"individual\",\n        \"panHash\": \"no-pan-INV-SEED-D\",\n        \"maskedPan\": \"XXXXXXXXXX\",\n        \"dematId\": \"DM-D1\",\n        \"maskedDemat\": \"DP-XXXX0414\",\n",
  "        \"bankId\": \"BK-D1\",\n        \"bankName\": \"HDFC Bank\",\n        \"maskedBankAccount\": \"XXXX4102\",\n        \"category\": \"retail\",\n        \"lots\": 1,\n        \"sharesApplied\": 10,\n",
  "        \"bidPricePerSharePaisa\": 10000,\n        \"discountPerSharePaisa\": 0,\n        \"netBidPricePerSharePaisa\": 10000,\n        \"appliedAmountPaisa\": 100000,\n",
  "        \"submittedAt\": \"2027-01-01T10:00:00+05:30\"\n      },\n      \"allotmentStatus\": \"partial\",\n      \"allottedShares\": 5,\n      \"latestCheckStatus\": \"partial\",\n",
  "      \"allotmentCheckId\": \"CHK-0007\",\n      \"allotmentProvenance\": \"manual_confirmed\",\n      \"hasUnresolvedLatestCheck\": false\n    },\n    {\n      \"id\": \"APP-R1\",\n",
  "      \"ipoId\": \"IPO-OPEN\",\n      \"investorId\": \"INV-R\",\n      \"dematId\": \"DM-R1\",\n      \"bankId\": \"BK-R1\",\n      \"category\": \"retail\",\n      \"lots\": 1,\n      \"revision\": 1,\n",
  "      \"submitted\": true,\n      \"snapshot\": {\n        \"applicationId\": \"APP-R1\",\n        \"ipoId\": \"IPO-OPEN\",\n        \"ipoName\": \"Open Synthetic IPO\",\n        \"board\": \"mainboard\",\n",
  "        \"ruleProfileId\": \"MAINBOARD_ACTIVE\",\n        \"ruleProfileVersion\": 1,\n        \"investorId\": \"INV-R\",\n        \"investorFullName\": \"Ref Blank Test\",\n",
  "        \"entityType\": \"individual\",\n        \"panHash\": \"no-pan-r\",\n        \"maskedPan\": \"XXXXXXXXXX\",\n        \"dematId\": \"DM-R1\",\n        \"maskedDemat\": \"DP-XXXXXXXX\",\n",
  "        \"bankId\": \"BK-R1\",\n        \"bankName\": \"Primary Bank\",\n        \"maskedBankAccount\": \"XXXXXXXX\",\n        \"category\": \"retail\",\n        \"lots\": 1,\n",
  "        \"sharesApplied\": 10,\n        \"bidPricePerSharePaisa\": 10000,\n        \"discountPerSharePaisa\": 0,\n        \"netBidPricePerSharePaisa\": 10000,\n",
  "        \"appliedAmountPaisa\": 100000,\n        \"submittedAt\": \"2027-01-01T10:00:00+05:30\"\n      },\n      \"allotmentStatus\": \"not_checked\",\n      \"allottedShares\": 0\n    }\n  ],\n",
  "  \"capitalEvents\": [\n    {\n      \"eventId\": \"EV-0006\",\n      \"idempotencyKey\": \"allot-ev-seed-b1\",\n      \"applicationId\": \"APP-B1\",\n      \"ipoId\": \"IPO-OPEN\",\n",
  "      \"investorId\": \"INV-SEED-B\",\n      \"type\": \"ALLOTMENT_RESULT\",\n      \"amountPaisa\": 0,\n      \"bankTransactionDate\": \"2026-12-30\",\n",
  "      \"serverReceivedAt\": \"2027-01-01T10:00:00+05:30\",\n      \"allotmentCheckId\": \"CHK-0004\",\n      \"expectedDebitPaisa\": 0,\n      \"expectedReleasePaisa\": 0,\n",
  "      \"note\": \"Allotment result: not_allotted (0 shares)\"\n    },\n    {\n      \"eventId\": \"EV-0009\",\n      \"idempotencyKey\": \"allot-ev-seed-d1\",\n      \"applicationId\": \"APP-D1\",\n",
  "      \"ipoId\": \"IPO-OPEN\",\n      \"investorId\": \"INV-SEED-D\",\n      \"type\": \"ALLOTMENT_RESULT\",\n      \"amountPaisa\": 0,\n      \"bankTransactionDate\": \"2026-12-30\",\n",
  "      \"serverReceivedAt\": \"2027-01-01T10:00:00+05:30\",\n      \"allotmentCheckId\": \"CHK-0007\",\n      \"expectedDebitPaisa\": 0,\n      \"expectedReleasePaisa\": 0,\n",
  "      \"note\": \"Allotment result: partial (5 shares)\"\n    }\n  ],\n  \"applicationEvents\": [\n    {\n      \"eventId\": \"AEV-0001\",\n      \"applicationId\": \"APP-C1\",\n",
  "      \"type\": \"APPLICATION_SUBMITTED\",\n      \"timestamp\": \"2027-01-01T10:00:00+05:30\",\n      \"revision\": 1,\n      \"payload\": {\n        \"lots\": 1,\n        \"category\": \"retail\",\n",
  "        \"appliedAmountPaisa\": 100000\n      }\n    },\n    {\n      \"eventId\": \"AEV-0002\",\n      \"applicationId\": \"APP-B1\",\n      \"type\": \"APPLICATION_SUBMITTED\",\n",
  "      \"timestamp\": \"2027-01-01T10:00:00+05:30\",\n      \"revision\": 1,\n      \"payload\": {\n        \"lots\": 1,\n        \"category\": \"retail\",\n        \"appliedAmountPaisa\": 100000\n",
  "      }\n    },\n    {\n      \"eventId\": \"AEV-0003\",\n      \"applicationId\": \"APP-D1\",\n      \"type\": \"APPLICATION_SUBMITTED\",\n      \"timestamp\": \"2027-01-01T10:00:00+05:30\",\n",
  "      \"revision\": 1,\n      \"payload\": {\n        \"lots\": 1,\n        \"category\": \"retail\",\n        \"appliedAmountPaisa\": 100000\n      }\n    },\n    {\n      \"eventId\": \"AEV-0005\",\n",
  "      \"applicationId\": \"APP-B1\",\n      \"type\": \"ALLOTMENT_CHECKED\",\n      \"timestamp\": \"2027-01-01T10:00:00+05:30\",\n      \"revision\": 1,\n      \"payload\": {\n",
  "        \"checkId\": \"CHK-0004\",\n        \"status\": \"not_allotted\",\n        \"allottedShares\": 0,\n        \"provenance\": \"manual_confirmed\"\n      }\n    },\n    {\n",
  "      \"eventId\": \"AEV-0008\",\n      \"applicationId\": \"APP-D1\",\n      \"type\": \"ALLOTMENT_CHECKED\",\n      \"timestamp\": \"2027-01-01T10:00:00+05:30\",\n      \"revision\": 1,\n",
  "      \"payload\": {\n        \"checkId\": \"CHK-0007\",\n        \"status\": \"partial\",\n        \"allottedShares\": 5,\n        \"provenance\": \"manual_confirmed\"\n      }\n    },\n    {\n",
  "      \"eventId\": \"AEV-0010\",\n      \"applicationId\": \"APP-R1\",\n      \"type\": \"APPLICATION_SUBMITTED\",\n      \"timestamp\": \"2027-01-01T10:00:00+05:30\",\n      \"revision\": 1,\n",
  "      \"payload\": {\n        \"lots\": 1,\n        \"category\": \"retail\",\n        \"appliedAmountPaisa\": 100000\n      }\n    }\n  ],\n  \"allotmentChecks\": [\n    {\n",
  "      \"checkId\": \"CHK-0004\",\n      \"applicationId\": \"APP-B1\",\n      \"checkedAt\": \"2027-01-01T10:00:00+05:30\",\n      \"status\": \"not_allotted\",\n      \"allottedShares\": 0,\n",
  "      \"provenance\": \"manual_confirmed\",\n      \"rawNote\": \"seed\",\n      \"overriddenByManual\": true,\n      \"idempotencyKey\": \"seed-b1\",\n",
  "      \"idempotencyFingerprint\": \"[\\\"APP-B1\\\",\\\"not_allotted\\\",0,\\\"manual_confirmed\\\",null,\\\"seed\\\",\\\"2027-01-01T10:00:00+05:30\\\",\\\"2026-12-30\\\",false]\"\n    },\n    {\n",
  "      \"checkId\": \"CHK-0007\",\n      \"applicationId\": \"APP-D1\",\n      \"checkedAt\": \"2027-01-01T10:00:00+05:30\",\n      \"status\": \"partial\",\n      \"allottedShares\": 5,\n",
  "      \"provenance\": \"manual_confirmed\",\n      \"rawNote\": \"seed\",\n      \"overriddenByManual\": true,\n      \"idempotencyKey\": \"seed-d1\",\n",
  "      \"idempotencyFingerprint\": \"[\\\"APP-D1\\\",\\\"partial\\\",5,\\\"manual_confirmed\\\",null,\\\"seed\\\",\\\"2027-01-01T10:00:00+05:30\\\",\\\"2026-12-30\\\",false]\"\n    }\n  ],\n",
  "  \"timelineHistory\": [],\n  \"allotmentIdempotency\": [\n    [\n      \"seed-b1\",\n      {\n        \"checkId\": \"CHK-0004\",\n",
  "        \"fingerprint\": \"[\\\"APP-B1\\\",\\\"not_allotted\\\",0,\\\"manual_confirmed\\\",null,\\\"seed\\\",\\\"2027-01-01T10:00:00+05:30\\\",\\\"2026-12-30\\\",false]\"\n      }\n    ],\n    [\n      \"seed-d1\",\n",
  "      {\n        \"checkId\": \"CHK-0007\",\n        \"fingerprint\": \"[\\\"APP-D1\\\",\\\"partial\\\",5,\\\"manual_confirmed\\\",null,\\\"seed\\\",\\\"2027-01-01T10:00:00+05:30\\\",\\\"2026-12-30\\\",false]\"\n",
  "      }\n    ]\n  ],\n  \"eventSeq\": 11\n}",
].join("");

describe("cross-version compatibility with the 86e3c1f8 persisted format", () => {
  it("restores and exports the frozen old snapshot unchanged", () => {
    const engine = new CapitalLedgerEngine();
    engine.restoreState(JSON.parse(FROZEN_86E3C1F8));
    const out = engine.exportState();
    expect(out).toEqual(JSON.parse(FROZEN_86E3C1F8));
    expect(JSON.stringify(out)).not.toContain("savedUnverified");

    const advika = out.investors.find((i) => i.id === "INV-SEED-A")!;
    expect(advika.defaultDematId).toBe("DM-A2");
    expect(advika.defaultBankId).toBe("BK-A2");
    expect(effectiveDefaultDematId(advika)).toBe("DM-A1");
    expect(effectiveDefaultBankId(advika)).toBe("BK-A1");
    expect(out.investors.find((i) => i.id === "INV-G")!.banks.find((b) => b.id === "BK-G2")!.maskedAccount).toBe("legacyseed@okbank");
    const ref = out.applications.find((a) => a.id === "APP-R1")!;
    expect(ref.dematId).toBe("DM-R1");
    expect(ref.bankId).toBe("BK-R1");
  });

  it("round-trips the frozen old snapshot through cloud document encryption", async () => {
    const snapshot = JSON.parse(FROZEN_86E3C1F8) as EngineStateSnapshot;
    const passphrase = "SyntheticVault#2026";
    const doc = await buildCloudVaultDocument({ snapshot, passphrase, revision: 3, deviceId: "synthetic-device", nowIso: "2027-01-02T10:00:00.000Z" });
    const decrypted = await decryptCloudVaultDocument(doc, passphrase);
    expect(decrypted).toEqual(snapshot);
    const engine = new CapitalLedgerEngine();
    engine.restoreState(decrypted);
    expect(engine.exportState()).toEqual(snapshot);
  });

  it("keeps unknown fields written into existing investor and account records", () => {
    const snapshot = JSON.parse(FROZEN_86E3C1F8);
    snapshot.investors[0].futureField = "keep-me";
    snapshot.investors[0].demats[0].futureRowField = "keep-row";
    const engine = new CapitalLedgerEngine();
    engine.restoreState(structuredClone(snapshot));
    expect(engine.exportState()).toEqual(snapshot);
  });
});

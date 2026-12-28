/**
 * Fill Claim Game own and first-dam black type for upcoming entries.
 * Run by hand after the pedigree-cache and black-type tables exist.
 * Deploy does not run this script. FormFav is not called.
 *
 *   node scripts/fill-claim-game-black-type.cjs
 */
"use strict";

async function main() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
    console.error("SUPABASE_URL and SUPABASE_SECRET_KEY are required.");
    process.exit(1);
  }
  const { fillClaimGameBlackType } = require("../dist/lib/claimGameBlackTypeFill");
  const result = await fillClaimGameBlackType({ fetchPages: true, log: console.log });
  if (result.pedigreeStatus != null) console.log("PedigreeQuery first HTTP status " + result.pedigreeStatus);
  if (result.stopped) console.log(result.stopped);
  console.log("unknown own " + result.unknownOwn + "; unknown dam " + result.unknownDam);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "black type fill failed");
    process.exit(1);
  });
}

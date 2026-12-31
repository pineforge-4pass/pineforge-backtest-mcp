/**
 * What the converter of the release that this server carries gets wrong without a message: a result whose script has such a form says so before
 * all else. It hangs on the converter and not on the release's number, for a release can be a new one with the same converter in it. With
 * another converter all of this falls silent by itself.
 */

import { requestFaults } from "./parity/request-faults.js";
import { HUB_CODEGEN, HUB_VERSION } from "./release.generated.js";

const FAULTY = "09e93490ff424fb059eeed53724720be3703d130";
const LIST = "https://github.com/pineforge-4pass/pineforge-codegen-oss/issues/867";

export const faultWarnings = (source: string, converter: string | null = HUB_CODEGEN, release = HUB_VERSION): string[] => converter !== FAULTY ? [] :
  requestFaults(source).map(({ line, what, instead, besides }) => `THE FIGURES BELOW ARE PROBABLY WRONG because of line ${line} of the script: ${what}. PineForge ${release} has this fault and gives no message of its own. ` +
    `${instead[0]!.toUpperCase()}${instead.slice(1)}, and run it again. ${besides === undefined ? "" : `${besides} `}The whole list: ${LIST}`);

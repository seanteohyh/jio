import { NextRequest } from "next/server";
import { requireUser } from "@/lib/auth";
import { badRequest, errorResponse, json } from "@/lib/api";
import { geocodeAddress } from "@/lib/onemap";

/**
 * Turns an address or postal code into coordinates for the "add a place"
 * forms — nobody should have to type latitude/longitude by hand. Backed by
 * OneMap's public search endpoint (Singapore only, matches the rest of the
 * app's Singapore-only assumptions).
 */
export async function GET(request: NextRequest) {
  try {
    await requireUser();
    const q = request.nextUrl.searchParams.get("q")?.trim();
    if (!q) return badRequest("Give an address or postal code to look up");

    const result = await geocodeAddress(q);
    if (!result) {
      // Per explicit instruction, once the OneMap bearer-token fix (PR
      // #124) shipped: if lookup still fails after that, say so plainly
      // rather than keep presenting this as an ordinary "try a more
      // specific address" case — three rounds of fixes (query-variant
      // retrying, a pin-drop/manual-coordinates fallback, then the auth
      // fix) landed without anyone able to confirm against the real
      // OneMap API or the real deployment that it's actually resolved.
      // "Drop a pin on the map instead" / "Enter coordinates manually"
      // still work regardless — they never depended on this lookup at
      // all — so adding a place is never actually blocked by this.
      return json({
        result: null,
        message:
          "Claude has failed and isn't able to solve this issue. Will revamp this another time.",
      });
    }

    return json({ result });
  } catch (error) {
    return errorResponse(error);
  }
}

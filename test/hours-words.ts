// The sentences on a market whose trading hours nobody has named, written out once for the tests that expect them. Their first half is the
// engine image's own, so that people know it again.

/** Nothing is stated of the market. */
export const NOBODY_SAID =
  "Nobody named the market of this file, so it counts as one that trades round the clock, in UTC. If yours has trading hours or another time zone, " +
  "its days, weeks and months are cut in the wrong place, and `hour` or `dayofweek` is UTC's. Name it in `syminfo`, for a US share `\"type\": \"stock\", " +
  "\"timezone\": \"America/New_York\", \"session\": \"0930-1600\"`; for a coin `\"type\": \"crypto\"` is enough.";

/** Its type is stated, and it isn't a coin's. */
export const NO_HOURS =
  "Nobody named the trading hours of this market, so it counts as one that trades round the clock, in UTC. If it has trading hours or another time zone, " +
  "its days, weeks and months are cut in the wrong place, and `hour` or `dayofweek` is UTC's. Name them in `syminfo`, for a US share " +
  "`\"timezone\": \"America/New_York\", \"session\": \"0930-1600\"`.";

/**
 * The step in which the prices of a file move: the greatest of which all of them are multiples.
 *
 * It is told, never used by itself. An exchange prints its prices in its price step, and a few dozen of them show it; but
 * a share's prices that were put right for dividends and splits have more digits than the exchange ever had, and only the
 * person who has the file knows which it is.
 */

/** A price step is within 1e-12..1e12, given by hand or read here. */
const MOST_DIGITS = 12;

const divisor = (a: number, b: number): number => (b === 0 ? a : divisor(b, a % b));

export interface PriceStep {
  /** One price, in the digits that the file has. */
  add(price: string): void;
  /** Undefined where there was no price, or one that is no plain decimal number. */
  value(): number | undefined;
}

export function priceStep(): PriceStep {
  let digits = 0;
  let step = 0; // in units of 10^-digits
  let plain = true;
  return {
    add(price) {
      const [, whole, fraction = ""] = /^-?(\d+)(?:\.(\d*?)0*)?$/.exec(price) ?? [];
      if (whole === undefined) { plain = false; return; }
      if (fraction.length > digits) {
        step *= 10 ** (fraction.length - digits);
        digits = fraction.length;
      }
      const units = Number(whole + fraction.padEnd(digits, "0"));
      if (!Number.isSafeInteger(units) || !Number.isSafeInteger(step)) { plain = false; return; }
      step = divisor(units, step);
    },
    value: () => (plain && step > 0 && digits <= MOST_DIGITS ? Number(`${step}e-${digits}`) : undefined),
  };
}

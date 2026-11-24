// Generated from runtime/counts.ts by scripts/generate.mjs.
/** Exact decimal text in the SDK; the Admin API sends Count as a JSON number. */
export type Count = string;

const _I128_MIN_MAGNITUDE = "170141183460469231731687303715884105728";
const _I128_MAX = "170141183460469231731687303715884105727";

/** Validate scale 6 and the signed i128 mantissa without converting through a float. */
export function countFromDecimal(text: string): Count {
  if (typeof text !== "string") throw new TypeError("Count requires decimal text before numeric conversion");
  const plain = plainCount(text);
  if (plain !== undefined) return plain;
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) throw new TypeError("Count must be decimal JSON number text");
  const digits = (match[2] + (match[3] ?? "")).replace(/^0+/, "");
  if (!digits) return "0";
  const exponentText = match[4] ?? "0";
  if (exponentText.replace(/^[+-]?0*/, "").length > 8)
    throw new RangeError("Count is outside the exact scale-6 range");
  const shift = 6 + Number(exponentText) - (match[3]?.length ?? 0);
  let scaled: string;
  if (shift < 0) {
    const end = digits.length + shift;
    if (end < 0 || /[1-9]/.test(digits.slice(end)))
      throw new RangeError("Count has more than six decimal places");
    scaled = digits.slice(0, end) || "0";
  } else {
    if (digits.length + shift > 39)
      throw new RangeError("Count is outside the exact scale-6 range");
    // Fewer than 39 digits is below 10^38 < 2^127, so it is in range without padding.
    if (digits.length + shift < 39) return text;
    scaled = digits + "0".repeat(shift);
  }
  if (scaled.length > 39) throw new RangeError("Count is outside the exact scale-6 range");
  if (scaled.length < 39) return text;
  // Both operands contain exactly 39 digits without leading zeros.
  if (scaled > (match[1] ? _I128_MIN_MAGNITUDE : _I128_MAX))
    throw new RangeError("Count is outside the exact scale-6 range");
  return text;
}

/**
 * The result for the common spelling: no exponent, at most six decimals, and fewer than 33
 * integer digits, which is always in range. Anything else is undefined and takes the full
 * check above, which also produces every refusal.
 */
function plainCount(text: string): Count | undefined {
  const end = text.length;
  let i = text.charCodeAt(0) === 0x2d ? 1 : 0;
  const start = i;
  let c = text.charCodeAt(i);
  if (c === 0x30) c = text.charCodeAt(++i);
  else if (c >= 0x31 && c <= 0x39) do c = text.charCodeAt(++i); while (c >= 0x30 && c <= 0x39);
  else return undefined;
  const integer = i - start;
  let nonzeroFraction = false;
  if (c === 0x2e) {
    const fraction = ++i;
    for (c = text.charCodeAt(i); c >= 0x30 && c <= 0x39; c = text.charCodeAt(++i)) if (c !== 0x30) nonzeroFraction = true;
    if (i === fraction || i - fraction > 6) return undefined;
  }
  if (i !== end) return undefined;
  // A zero integer part strips with the fraction's leading zeros: all zero digits is "0".
  if (integer === 1 && text.charCodeAt(start) === 0x30) return nonzeroFraction ? text : "0";
  return integer + 6 < 39 ? text : undefined;
}

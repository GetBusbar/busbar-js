// Generated from runtime/counts.ts by scripts/generate.mjs.
/** Exact decimal text in the SDK; the Admin API sends Count as a JSON number. */
export type Count = string;

const _COUNT_SCALE = 6;
const _COUNT_RANGE_ERROR = "Count is outside the exact scale-6 range";
const _I128_MIN_MAGNITUDE = "170141183460469231731687303715884105728";
const _I128_MAX = "170141183460469231731687303715884105727";
const _MANTISSA_DIGITS = _I128_MAX.length;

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
    throw new RangeError(_COUNT_RANGE_ERROR);
  const shift = _COUNT_SCALE + Number(exponentText) - (match[3]?.length ?? 0);
  const scaledLength = digits.length + shift;
  if (shift < 0 && (scaledLength < 0 || /[1-9]/.test(digits.slice(scaledLength))))
    throw new RangeError("Count has more than six decimal places");
  if (scaledLength > _MANTISSA_DIGITS) throw new RangeError(_COUNT_RANGE_ERROR);
  if (scaledLength < _MANTISSA_DIGITS) return text;
  // Only a boundary-width magnitude needs its scaled digits for the comparison.
  const scaled = shift < 0 ? digits.slice(0, scaledLength) : digits.padEnd(scaledLength, "0");
  if (scaled > (match[1] ? _I128_MIN_MAGNITUDE : _I128_MAX))
    throw new RangeError(_COUNT_RANGE_ERROR);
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
    if (i === fraction || i - fraction > _COUNT_SCALE) return undefined;
  }
  if (i !== end) return undefined;
  // A zero integer part strips with the fraction's leading zeros: all zero digits is "0".
  if (integer === 1 && text.charCodeAt(start) === 0x30) return nonzeroFraction ? text : "0";
  return integer + _COUNT_SCALE < _MANTISSA_DIGITS ? text : undefined;
}

// A byte count as ActiveSupport 8.1.3.1's English number_to_human_size writes it (number_to_human_size_converter.rb,
// number_to_rounded_converter.rb and rounding_helper.rb at rails/rails@845165d9; locale/en.yml:91-117): precision 3,
// significant, insignificant zeros stripped, no delimiter, "%n %u", the units Byte, Bytes, KB, MB, GB, TB, PB, EB, ZB.
//
// The unit is the largest power of 1024 at most `bytes`, chosen before rounding (1023.95 KB is "1020 KB"). Rails takes
// it from log(n) / log(1024) in floating point, which equals the integer comparison here for every n below 1024^4
// (the largest instance_media_attachments total is about 0.8 × 1024^4): there the ratio is at least about 2^-40 from
// an integer away from a power, and at the powers both give the exponent. Past it they can differ (1024^5 − 1 is
// "1 PB" to Rails, "1020 TB" here). The
// quotient by a power of two is exact, so it is the same double in Ruby and JavaScript, and both write it as its
// shortest decimal string (Float#to_s, Number::toString), which Rails rounds half up as a BigDecimal. toPrecision would
// round the binary value instead: (999.5).toPrecision(3) is "1.00e+3", where Rails writes "1000 KB".

const UNITS = ["KB", "MB", "GB", "TB", "PB", "EB", "ZB"] as const;
const SIGNIFICANT = 3;

// The digits before the decimal point of x > 0, as Rails' digit_count computes them.
const digitCount = (x: number) => Math.floor(Math.log10(x) + 1);

// The decimal string `value` (no exponent, positive) rounded half up to `places` decimals (negative: to tens and more),
// without trailing zeros.
function roundHalfUp(value: string, places: number): string {
  const [whole = "", fraction = ""] = value.split(".");
  const digits = BigInt(whole + fraction);
  const drop = fraction.length - places;
  let kept = digits;
  let scale = fraction.length;
  if (drop > 0) {
    const divisor = 10n ** BigInt(drop);
    kept = digits / divisor + (2n * (digits % divisor) >= divisor ? 1n : 0n);
    scale = places;
  }
  if (scale <= 0) {
    return String(kept * 10n ** BigInt(-scale));
  }
  const text = String(kept).padStart(scale + 1, "0");
  const decimals = text.slice(-scale).replace(/0+$/, "");
  return decimals === "" ? text.slice(0, -scale) : `${text.slice(0, -scale)}.${decimals}`;
}

// `bytes`, a safe integer of at least 0.
export function humanSize(bytes: number): string {
  if (bytes < 1024) {
    return bytes === 1 ? "1 Byte" : `${bytes} Bytes`;
  }
  let exponent = 0;
  let power = 1;
  while (exponent < UNITS.length && power * 1024 <= bytes) {
    power *= 1024;
    exponent += 1;
  }
  const quotient = bytes / power;
  return `${roundHalfUp(String(quotient), SIGNIFICANT - digitCount(quotient))} ${UNITS[exponent - 1]!}`;
}

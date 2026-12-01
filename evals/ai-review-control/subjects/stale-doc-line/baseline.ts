/**
 * How a byte count reads in a report.
 *
 * One formatter, so two reports never print the same size two ways: an
 * artefact's, a log's, a cache's.
 */

/** The units, smallest first. Each is `STEP` of the one before it. */
const UNITS = ["B", "KiB", "MiB", "GiB"] as const;
const STEP = 1024;

/**
 * `bytes` in the largest unit it reaches, with one decimal place above
 * bytes. Refuses anything that is not a whole number of bytes, so a NaN or a
 * negative never prints as a size.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new RangeError(`formatBytes: ${bytes} is not a byte count`);
  }
  let value = bytes;
  let unit = 0;
  // Compared as it will print, so a value that rounds up to `STEP` reads as
  // 1.0 of the next unit rather than as `STEP` of this one.
  while (unit < UNITS.length - 1 && Number(value.toFixed(1)) >= STEP) {
    value /= STEP;
    unit++;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${UNITS[unit]}`;
}

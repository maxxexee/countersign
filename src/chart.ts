/**
 * The one picture on the glasses: a sparkline of the last hour of closes.
 *
 * The host wants grayscale bytes, one per pixel, sized to the image container.
 * No axes, no labels, no smoothing: a line, so a glance answers "is it up or
 * down" before the wearer reads the number.
 */

export const CHART_W = 272
export const CHART_H = 88

export function sparkline(
  closes: number[],
  width = CHART_W,
  height = CHART_H,
): Uint8Array {
  const pixels = new Uint8Array(width * height)
  if (closes.length < 2) return pixels

  let min = Infinity
  let max = -Infinity
  for (const close of closes) {
    if (close < min) min = close
    if (close > max) max = close
  }
  const span = max - min || 1

  const xAt = (index: number) => Math.round((index * (width - 1)) / (closes.length - 1))
  const yAt = (close: number) => Math.round((1 - (close - min) / span) * (height - 1))

  const put = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return
    pixels[y * width + x] = 255
    if (y + 1 < height) pixels[(y + 1) * width + x] = 255
  }

  for (let i = 1; i < closes.length; i += 1) {
    const x0 = xAt(i - 1)
    const y0 = yAt(closes[i - 1])
    const x1 = xAt(i)
    const y1 = yAt(closes[i])
    const steps = Math.max(1, Math.abs(x1 - x0), Math.abs(y1 - y0))
    for (let step = 0; step <= steps; step += 1) {
      put(Math.round(x0 + ((x1 - x0) * step) / steps), Math.round(y0 + ((y1 - y0) * step) / steps))
    }
  }

  return pixels
}

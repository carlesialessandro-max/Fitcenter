/** Locandina newsletter: riduce lato lungo e comprime in JPEG per non appesantire l’email. */

export const EMAIL_LOCANDINA_MAX_EDGE = 640
export const EMAIL_LOCANDINA_TARGET_BYTES = 140 * 1024
export const EMAIL_BODY_WIDTH = 480
export const EMAIL_LOCANDINA_PICK_MAX_BYTES = 20 * 1024 * 1024

function blobToFile(blob: Blob, name: string): File {
  const base = name.replace(/\.[^.]+$/, "") || "locandina"
  return new File([blob], `${base}.jpg`, { type: "image/jpeg", lastModified: Date.now() })
}

async function loadBitmap(file: File): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" } as ImageBitmapOptions)
  } catch {
    return await createImageBitmap(file)
  }
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob)
        else reject(new Error("Impossibile comprimere la grafica"))
      },
      "image/jpeg",
      quality,
    )
  })
}

export async function compressLocandinaForEmail(file: File): Promise<{
  file: File
  fromBytes: number
  toBytes: number
  width: number
  height: number
}> {
  const fromBytes = file.size
  const bitmap = await loadBitmap(file)
  try {
    const scale = Math.min(1, EMAIL_LOCANDINA_MAX_EDGE / Math.max(bitmap.width, bitmap.height, 1))
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const alreadyLight =
      file.type === "image/jpeg" && fromBytes <= EMAIL_LOCANDINA_TARGET_BYTES && scale === 1
    if (alreadyLight) {
      return { file, fromBytes, toBytes: fromBytes, width: bitmap.width, height: bitmap.height }
    }

    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext("2d")
    if (!ctx) throw new Error("Canvas non disponibile")
    ctx.fillStyle = "#ffffff"
    ctx.fillRect(0, 0, width, height)
    ctx.drawImage(bitmap, 0, 0, width, height)

    let quality = 0.82
    let blob = await canvasToJpeg(canvas, quality)
    while (blob.size > EMAIL_LOCANDINA_TARGET_BYTES && quality > 0.52) {
      quality = Math.round((quality - 0.08) * 100) / 100
      blob = await canvasToJpeg(canvas, quality)
    }

    const out = blobToFile(blob, file.name)
    if (out.size >= fromBytes && scale === 1 && file.type === "image/jpeg") {
      return { file, fromBytes, toBytes: fromBytes, width: bitmap.width, height: bitmap.height }
    }
    return { file: out, fromBytes, toBytes: out.size, width, height }
  } finally {
    bitmap.close()
  }
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = []
  for (const para of String(text ?? "").replace(/\r\n/g, "\n").split("\n")) {
    const words = para.length ? para.split(/\s+/) : [""]
    let line = ""
    for (const word of words) {
      const test = line ? `${line} ${word}` : word
      if (ctx.measureText(test).width <= maxWidth) {
        line = test
        continue
      }
      if (line) lines.push(line)
      if (ctx.measureText(word).width <= maxWidth) {
        line = word
        continue
      }
      let chunk = ""
      for (const ch of word) {
        const next = chunk + ch
        if (ctx.measureText(next).width > maxWidth && chunk) {
          lines.push(chunk)
          chunk = ch
        } else chunk = next
      }
      line = chunk
    }
    lines.push(line)
  }
  return lines.slice(0, 48)
}

/** Locandina (se c’è) + testo in un JPEG: SMSHosting non sostituisce i campi nel modello HTML. */
export async function composeCampagnaEmailGraphic(input: {
  locandina?: File | null
  text: string
}): Promise<File> {
  const width = EMAIL_BODY_WIDTH
  const pad = 18
  const font = "16px Arial,Helvetica,sans-serif"
  const lineH = 24
  const text = String(input.text ?? "").replace(/\*\*/g, "").trim()
  let imgW = 0
  let imgH = 0
  let bitmap: ImageBitmap | null = null
  if (input.locandina) {
    bitmap = await loadBitmap(input.locandina)
    const scale = width / Math.max(bitmap.width, 1)
    imgW = width
    imgH = Math.max(1, Math.round(bitmap.height * scale))
  }
  const canvas = document.createElement("canvas")
  const ctx = canvas.getContext("2d")
  if (!ctx) {
    bitmap?.close()
    throw new Error("Canvas non disponibile")
  }
  ctx.font = font
  const lines = text ? wrapLines(ctx, text, width - pad * 2) : []
  const textH = lines.length ? pad + lines.length * lineH + pad : 0
  canvas.width = width
  canvas.height = Math.max(1, imgH + textH)
  ctx.fillStyle = "#ffffff"
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  if (bitmap) {
    ctx.drawImage(bitmap, 0, 0, imgW, imgH)
    bitmap.close()
  }
  if (lines.length) {
    ctx.fillStyle = "#111111"
    ctx.font = font
    ctx.textBaseline = "top"
    let y = imgH + pad
    for (const line of lines) {
      ctx.fillText(line, pad, y)
      y += lineH
    }
  }
  let quality = 0.86
  let blob = await canvasToJpeg(canvas, quality)
  while (blob.size > EMAIL_LOCANDINA_TARGET_BYTES && quality > 0.52) {
    quality = Math.round((quality - 0.08) * 100) / 100
    blob = await canvasToJpeg(canvas, quality)
  }
  return blobToFile(blob, "email-campagna.jpg")
}


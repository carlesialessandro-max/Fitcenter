/** Locandina newsletter: riduce lato lungo e comprime in JPEG per non appesantire l’email. */

export const EMAIL_LOCANDINA_MAX_EDGE = 640
export const EMAIL_LOCANDINA_TARGET_BYTES = 140 * 1024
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



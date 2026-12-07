/*
 * The server refuses uploads of about 1 MB and more, and a phone photo is usually several times that. Pictures are
 * therefore reduced in the browser before they are sent.
 */
export const UPLOAD_LIMIT_BYTES = 950 * 1024;

/** Each step is smaller than the one before; the first result that fits is used. */
const STEPS = [
  { side: 1600, quality: 0.85 },
  { side: 1280, quality: 0.8 },
  { side: 1024, quality: 0.72 },
  { side: 800, quality: 0.65 },
];

export async function shrinkImage(file: File): Promise<File> {
  const isPhoto = file.type.startsWith("image/") && !["image/gif", "image/svg+xml"].includes(file.type);
  if (!isPhoto || file.size <= UPLOAD_LIMIT_BYTES) return file;

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error("This picture could not be read. Please choose a JPG or PNG picture.");
  }
  for (const { side, quality } of STEPS) {
    const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext("2d");
    if (!context) break;
    // JPEG has no transparency, so transparent areas become white instead of black.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (blob && blob.size <= UPLOAD_LIMIT_BYTES) {
      return new File([blob], `${file.name.replace(/\.[^.]+$/, "")}.jpg`, { type: "image/jpeg" });
    }
  }
  throw new Error("This picture is too large to upload. Please choose a smaller one.");
}

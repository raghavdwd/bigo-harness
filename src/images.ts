export const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_REQUEST_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_REQUEST_IMAGES = 8;

export interface ImageAttachment {
  id: string;
  mediaType: ImageMediaType;
}

export interface DraftImage {
  bytes: Buffer;
  mediaType: ImageMediaType;
}

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const PNG_END = Buffer.from("0000000049454e44ae426082", "hex");
const JPEG_END = Buffer.from([0xff, 0xd9]);

export function isImage(image: DraftImage): boolean {
  const { bytes, mediaType } = image;
  if (bytes.length > MAX_IMAGE_BYTES) return false;

  switch (mediaType) {
    case "image/png":
      return bytes.length >= 45 && bytes.subarray(0, 8).equals(PNG_SIGNATURE) &&
        bytes.toString("ascii", 12, 16) === "IHDR" && bytes.subarray(-12).equals(PNG_END);
    case "image/jpeg":
      return bytes.length >= 8 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff &&
        bytes.lastIndexOf(JPEG_END) > 2;
    case "image/webp":
      return bytes.length >= 20 && bytes.toString("ascii", 0, 4) === "RIFF" &&
        bytes.readUInt32LE(4) === bytes.length - 8 && bytes.toString("ascii", 8, 12) === "WEBP" &&
        ["VP8 ", "VP8L", "VP8X"].includes(bytes.toString("ascii", 12, 16));
    default:
      return false;
  }
}

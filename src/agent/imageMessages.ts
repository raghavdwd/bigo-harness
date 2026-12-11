import { MAX_REQUEST_IMAGE_BYTES, MAX_REQUEST_IMAGES } from "../images.js";
import type { SessionStore } from "../session.js";
import type { Message, ProviderMessage } from "./types.js";

export function prepareImageMessages(messages: Message[], session?: SessionStore) {
  const outgoing: ProviderMessage[] = messages.slice();
  let missing = 0;
  let omitted = 0;
  let count = 0;
  let remainingBytes = MAX_REQUEST_IMAGE_BYTES;
  let full = false;

  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "user" || !Array.isArray(message.images) || !message.images.length) continue;
    const { images, ...sendable } = message;
    const imageUrls: string[] = [];
    for (const image of images) {
      if (full || count >= MAX_REQUEST_IMAGES || remainingBytes === 0) {
        omitted++;
        continue;
      }
      const bytes = session?.readImage(image);
      if (!bytes) {
        missing++;
        continue;
      }
      if (bytes.length > remainingBytes) {
        omitted++;
        full = true;
        continue;
      }
      imageUrls.push(`data:${image.mediaType};base64,${bytes.toString("base64")}`);
      remainingBytes -= bytes.length;
      count++;
    }
    outgoing[index] = imageUrls.length
      ? { ...sendable, imageUrls }
      : { ...sendable, content: sendable.content?.trim() ? sendable.content : "[Image attachment unavailable]" };
  }
  return { outgoing, missing, omitted };
}

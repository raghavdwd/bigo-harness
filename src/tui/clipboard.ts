import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { IMAGE_MEDIA_TYPES, isImage, MAX_IMAGE_BYTES, type DraftImage } from "../images.js";

const exec = promisify(execFile);

export async function readClipboardImage(signal: AbortSignal): Promise<DraftImage> {
  const wayland = Boolean(process.env.WAYLAND_DISPLAY || process.env.WAYLAND_SOCKET);
  if (process.platform !== "linux" || (!wayland && !process.env.DISPLAY)) {
    throw new Error("Image paste needs a Linux Wayland or X11 clipboard.");
  }

  const helper = wayland ? "wl-paste" : "xclip";
  const xclipArgs = ["-selection", "clipboard", "-out", "-target"];
  const options = { signal, timeout: 3000, encoding: "buffer" as const };
  let phase: "types" | "image" = "types";
  try {
    const { stdout: types } = await exec(helper, wayland ? ["--list-types"] : [...xclipArgs, "TARGETS"], {
      ...options,
      maxBuffer: 64 * 1024,
    });
    const targets = types.toString("utf8").split(/\s+/);
    const mediaType = IMAGE_MEDIA_TYPES.find((type) => targets.includes(type));
    if (mediaType) {
      phase = "image";
      const { stdout: bytes } = await exec(helper, wayland ? ["--no-newline", "--type", mediaType] : [...xclipArgs, mediaType], {
        ...options,
        maxBuffer: MAX_IMAGE_BYTES,
      });
      const image = { bytes, mediaType };
      if (isImage(image)) return image;
    }
  } catch (err) {
    if (signal.aborted) throw err;
    const { code, killed } = err as NodeJS.ErrnoException & { killed?: boolean };
    if (code === "ENOENT") throw new Error(`Install ${helper} to paste clipboard images.`);
    if (phase === "image" && code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new Error("Clipboard image exceeds the 5 MiB limit.");
    }
    if (killed) throw new Error("Clipboard read timed out. Try pasting again.");
    if (phase === "image") throw new Error("Could not read the clipboard image. Try copying it again.");
  }
  if (phase === "image") throw new Error("Clipboard image is invalid. Try copying it again.");
  throw new Error("No PNG, JPEG, or WebP image on the clipboard.");
}

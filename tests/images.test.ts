import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareImageMessages } from "../src/agent/imageMessages.js";
import { runAgent } from "../src/agent/loop.js";
import { OpenAICompatibleProvider } from "../src/agent/provider.js";
import { MAX_IMAGE_BYTES, MAX_REQUEST_IMAGES, type DraftImage } from "../src/images.js";
import { SessionStore } from "../src/session.js";
import { entriesFromMessages } from "../src/tui/state.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRfkAAAAASUVORK5CYII=";
const image: DraftImage = { mediaType: "image/png", bytes: Buffer.from(png, "base64") };
const imagePart = { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } };
const reply = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "bigo-images-"));
  vi.stubEnv("BIGO_HOME", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function runOptions(session: SessionStore, fetchFn: typeof fetch) {
  return {
    provider: new OpenAICompatibleProvider(undefined, { fetchFn }),
    model: "test-model",
    cwd: home,
    session,
    systemPrompt: "system",
    permission: async () => false,
  };
}

describe("session images", () => {
  it("persists private image references and sends them in image-only and resumed turns", async () => {
    const bodies: unknown[][] = [];
    const fetchFn: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)).messages);
      return new Response(reply);
    };
    const session = new SessionStore("test");
    await runAgent({ ...runOptions(session, fetchFn), task: "", images: [image] });

    const resumed = new SessionStore("test");
    const history = resumed.loadMessages();
    expect(entriesFromMessages(history)[0]).toMatchObject({ kind: "user", text: "", imageCount: 1 });
    expect(fs.readFileSync(resumed.file, "utf8")).not.toContain(png);
    const reference = history[0].images![0];
    const attachments = path.join(home, "sessions", "attachments");
    const [directory] = fs.readdirSync(attachments);
    const stored = path.join(attachments, directory, reference.id);
    if (process.platform !== "win32") {
      expect(fs.statSync(path.dirname(stored)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(stored).mode & 0o777).toBe(0o600);
    }
    expect(new SessionStore("different").readImage(reference)).toBeUndefined();
    await runAgent({ ...runOptions(resumed, fetchFn), task: "follow up", history });

    expect(bodies[0][1]).toEqual({ role: "user", content: [imagePart] });
    expect(bodies[1][1]).toEqual(bodies[0][1]);
    expect(bodies[1].at(-1)).toEqual({ role: "user", content: "follow up" });
  });

  it("sends text with images and reports older or unavailable attachments", () => {
    const session = new SessionStore("history");
    const first = session.appendUserMessage("older", [image]);
    const missingImage = { id: "00000000-0000-4000-8000-000000000000", mediaType: "image/png" as const };
    const newest = session.appendUserMessage("newest", [image]);
    newest.images!.push(missingImage);
    const missing = { role: "user" as const, content: "", images: [missingImage] };
    const middle = Array.from({ length: MAX_REQUEST_IMAGES - 1 }, () => session.appendUserMessage("", [image]));

    const { outgoing, omitted, missing: missingCount } = prepareImageMessages([first, ...middle, newest, missing], session);

    expect(omitted).toBe(1);
    expect(missingCount).toBe(2);
    expect(outgoing[0]).toEqual({ role: "user", content: "older" });
    expect(outgoing.at(-2)).toEqual({ role: "user", content: "newest", imageUrls: [imagePart.image_url.url] });
    expect(outgoing.at(-1)).toEqual({ role: "user", content: "[Image attachment unavailable]" });
  });

  it("does not record malformed images", () => {
    const session = new SessionStore("malformed");
    expect(() => session.appendUserMessage("", [{ ...image, bytes: image.bytes.subarray(0, 30) }])).toThrow(/invalid/);
    expect(session.loadMessages()).toEqual([]);
  });

  it("prioritizes the latest images when history exceeds the byte limit", () => {
    const session = new SessionStore("byte-limit");
    const history = ["oldest", "recent", "newest"].map((text) => session.appendUserMessage(text, [image]));
    vi.spyOn(session, "readImage").mockReturnValue(Buffer.alloc(MAX_IMAGE_BYTES));
    const { outgoing, omitted } = prepareImageMessages(history, session);
    expect(omitted).toBe(1);
    expect(outgoing[0]).toEqual({ role: "user", content: "oldest" });
    expect(outgoing.slice(1).every((message) => message.imageUrls?.length === 1)).toBe(true);
  });

  it("removes newly written images if recording the turn fails", () => {
    const session = new SessionStore("failed-write");
    vi.spyOn(session, "appendMessage").mockImplementationOnce(() => { throw new Error("Write failed"); });
    expect(() => session.appendUserMessage("describe", [image])).toThrow("Write failed");
    const attachments = path.join(home, "sessions", "attachments");
    const [directory] = fs.readdirSync(attachments);
    expect(fs.readdirSync(path.join(attachments, directory))).toEqual([]);
    expect(session.loadMessages()).toEqual([]);
  });

  it.each([
    [400, "Model does not support image_url inputs"],
    [404, "No endpoints support the requested input modality"],
    [200, "Model does not support image_url inputs"],
  ])("explains image rejection from a provider with HTTP status %i", async (status, message) => {
    const error = JSON.stringify({ error: { message } });
    const fetchFn: typeof fetch = async (_url, init) => {
      expect(JSON.parse(String(init?.body)).messages.at(-1)).toEqual({
        role: "user",
        content: [{ type: "text", text: "describe" }, imagePart],
      });
      return new Response(status === 200 ? `data: ${error}\n\n` : error, { status });
    };
    const session = new SessionStore("rejection");
    await expect(runAgent({ ...runOptions(session, fetchFn), task: "describe", images: [image] }))
      .rejects.toThrow(/vision-capable model/);
  });
});

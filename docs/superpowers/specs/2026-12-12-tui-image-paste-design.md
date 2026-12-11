# TUI image paste

BigO users can copy a screenshot on Linux, press Ctrl+V to attach it to the TUI draft, and press Enter to send it to a vision-capable model. The draft and transcript show a short attachment label. Esc removes the latest attachment from the draft. A message may contain an image without text.

## Approaches

- Keep image bytes in memory. This requires less storage code, and closing BigO would end access to the images. The user chose to retain them on resume.
- Store image bytes in the session JSONL. The session is self-contained, at the cost of large base64 lines that the session picker would have to read. Store separate private image files and keep their references in the JSONL instead. This is the proposed implementation of the user's choice.

## Clipboard and model

Read PNG, JPEG, or WebP from the Linux clipboard on Ctrl+V. Use `wl-paste` on Wayland and `xclip` when running on X11. Show a short message if the clipboard has no supported image or the helper is unavailable. Limit both the clipboard read and the total bytes included in each model request. Existing terminal text paste remains available.

On Enter, save each image in private BigO session storage and record its reference with the user message. Convert references to OpenAI-compatible `image_url` parts when building the model request. If the provider rejects image input, tell the user to switch to a vision-capable model. Resume restores the attachment labels and includes the stored images in follow-up context. If a stored image is missing or older images exceed the request limit, show that in the session and send the available context. Text-only and legacy sessions continue to use the existing message format.

## Verification

Drive the TUI in a terminal with a clipboard fixture and a mock OpenAI-compatible provider. Verify the outgoing image bytes, image-only sends, draft removal, and image context after restarting BigO. Cover malformed or missing images and text-only sessions in tests.

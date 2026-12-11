import { useStdin, useStdout } from "ink";
import { useEffect, useEffectEvent } from "react";

const mouseOn = "\x1b[?1000h\x1b[?1006h";
const mouseOff = "\x1b[?1006l\x1b[?1000l";
const mouseOrPaste = /\x1b\[(?:20[01]~|<(\d{1,3});\d{1,5};\d{1,5}([Mm]))/g;
const partialSequence = /\x1b(?:\[(?:2(?:0[01]?)?|<\d{0,3}(?:;\d{0,5}){0,2})?)?$/;

export function createMouseWheelReader(onWheel: (direction: -1 | 1) => void) {
  let pending = "";
  let pasting = false;

  return (chunk: string) => {
    const input = pending + chunk;
    pending = partialSequence.exec(input)?.[0] ?? "";

    for (const [sequence, button, action] of input.matchAll(mouseOrPaste)) {
      if (sequence === "\x1b[200~") pasting = true;
      else if (sequence === "\x1b[201~") pasting = false;
      else if (!pasting && action === "M") {
        const code = Number(button) & ~0b11100; // Ignore Shift, Alt, and Ctrl modifier bits.
        if (code === 64) onWheel(-1);
        else if (code === 65) onWheel(1);
      }
    }
  };
}

export function useMouseWheel(enabled: boolean, onWheel: (direction: -1 | 1) => void) {
  const { stdin, isRawModeSupported } = useStdin();
  const { stdout } = useStdout();
  const handleWheel = useEffectEvent(onWheel);

  useEffect(() => {
    if (!enabled || !("isTTY" in stdout && stdout.isTTY) || !isRawModeSupported) return;

    const read = createMouseWheelReader(handleWheel);
    const onData = (chunk: string | Buffer) => read(chunk.toString());
    // Observe the chunks read by Ink before its keyboard parser drops mouse reports.
    stdin.on("data", onData);
    stdout.write(mouseOn);
    return () => {
      stdin.off("data", onData);
      stdout.write(mouseOff);
    };
  }, [enabled, stdin, stdout, isRawModeSupported]);
}

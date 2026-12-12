import { useStdin, useStdout } from "ink";
import { useEffect, useEffectEvent } from "react";

const mouseOn = "\x1b[?1000h\x1b[?1006h";
const mouseOff = "\x1b[?1006l\x1b[?1000l";
const mouseOrPaste = /\x1b\[(?:20[01]~|<(\d{1,3});\d{1,5};(\d{1,5})([Mm]))/g;
const partialSequence = /\x1b(?:\[(?:2(?:0[01]?)?|<\d{0,3}(?:;\d{0,5}){0,2})?)?$/;

export function createMouseReader(onWheel: (direction: -1 | 1) => void, onClick: (row: number) => void) {
  let pending = "";
  let pasting = false;

  return (chunk: string) => {
    const input = pending + chunk;
    pending = partialSequence.exec(input)?.[0] ?? "";

    for (const [sequence, button, row, action] of input.matchAll(mouseOrPaste)) {
      if (sequence === "\x1b[200~") pasting = true;
      else if (sequence === "\x1b[201~") pasting = false;
      else if (!pasting && action === "M") {
        const code = Number(button) & ~0b11100; // Ignore Shift, Alt, and Ctrl modifier bits.
        if (code === 64) onWheel(-1);
        else if (code === 65) onWheel(1);
        else if (code === 0) onClick(Number(row) - 1);
      }
    }
  };
}

export function useTranscriptMouse(enabled: boolean, onWheel: (direction: -1 | 1) => void, onClick: (row: number) => void) {
  const { stdin, isRawModeSupported } = useStdin();
  const { stdout } = useStdout();
  const handleWheel = useEffectEvent(onWheel);
  const handleClick = useEffectEvent(onClick);

  useEffect(() => {
    if (!enabled || !("isTTY" in stdout && stdout.isTTY) || !isRawModeSupported) return;

    const read = createMouseReader(handleWheel, handleClick);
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

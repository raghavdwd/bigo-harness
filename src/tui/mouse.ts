import { useStdin, useStdout } from "ink";
import type { DOMElement } from "ink";
import { useEffect, useEffectEvent } from "react";

const mouseOn = "\x1b[?1000h\x1b[?1006h";
const mouseOff = "\x1b[?1006l\x1b[?1000l";
const mouseOrPaste = /\x1b\[(?:20[01]~|<(\d{1,3});(\d{1,5});(\d{1,5})([Mm]))/g;
const partialSequence = /\x1b(?:\[(?:2(?:0[01]?)?|<\d{0,3}(?:;\d{0,5}){0,2})?)?$/;

export function createMouseReader(
  onWheel: (direction: -1 | 1, row: number, column: number) => void,
  onClick: (row: number, column: number) => void,
) {
  let pending = "";
  let pasting = false;

  return (chunk: string) => {
    const input = pending + chunk;
    pending = partialSequence.exec(input)?.[0] ?? "";

    for (const [sequence, button, column, row, action] of input.matchAll(mouseOrPaste)) {
      if (sequence === "\x1b[200~") pasting = true;
      else if (sequence === "\x1b[201~") pasting = false;
      else if (!pasting && action === "M") {
        const code = Number(button) & ~0b11100; // Ignore Shift, Alt, and Ctrl modifier bits.
        const y = Number(row) - 1;
        const x = Number(column) - 1;
        if (code === 64) onWheel(-1, y, x);
        else if (code === 65) onWheel(1, y, x);
        else if (code === 0) onClick(y, x);
      }
    }
  };
}

export function terminalBounds(node: DOMElement | null) {
  let top = 0;
  let left = 0;
  const yoga = node?.yogaNode;
  if (!yoga) return;
  for (let current: DOMElement | null = node; current?.yogaNode; current = current.parentNode ?? null) {
    if (!current.yogaNode.getComputedWidth() || !current.yogaNode.getComputedHeight()) return;
    top += current.yogaNode.getComputedTop();
    left += current.yogaNode.getComputedLeft();
  }
  return { top, left, bottom: top + yoga.getComputedHeight(), right: left + yoga.getComputedWidth() };
}

export function hitTest(node: DOMElement | null, row: number, column: number): boolean {
  const bounds = terminalBounds(node);
  return Boolean(bounds && row >= bounds.top && row < bounds.bottom && column >= bounds.left && column < bounds.right);
}

export function useTranscriptMouse(
  enabled: boolean,
  onWheel: (direction: -1 | 1, row: number, column: number) => void,
  onClick: (row: number, column: number) => void,
) {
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

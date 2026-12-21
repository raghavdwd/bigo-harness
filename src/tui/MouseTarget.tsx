import { Box, type BoxProps, type DOMElement } from "ink";
import { createContext, useCallback, useContext, useRef, type ReactNode } from "react";
import { hitTest } from "./mouse.js";

export type MouseTargets = Map<DOMElement, () => void>;
export const MouseTargetContext = createContext<MouseTargets | null>(null);

export function dispatchMouseClick(targets: MouseTargets, row: number, column: number): boolean {
  for (const [node, click] of targets) {
    if (hitTest(node, row, column)) {
      click();
      return true;
    }
  }
  return false;
}

export function MouseTarget({ onClick, children, ...props }: BoxProps & {
  onClick?: () => void;
  children: ReactNode;
}) {
  const targets = useContext(MouseTargetContext);
  const held = useRef<DOMElement | null>(null);
  const attach = useCallback((node: DOMElement | null) => {
    if (held.current) targets?.delete(held.current);
    held.current = node;
    if (node && onClick) targets?.set(node, onClick);
  }, [onClick, targets]);
  return <Box {...props} ref={attach}>{children}</Box>;
}

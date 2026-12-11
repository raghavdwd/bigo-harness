import { createContext, useContext, type ReactNode } from "react";
import { BUILTIN_THEMES, type Theme } from "./themes.js";

const defaultTheme = BUILTIN_THEMES.find((t) => t.name === "midnight") ?? BUILTIN_THEMES[0];

export const ThemeContext = createContext<Theme>(defaultTheme);

export function ThemeProvider({ theme, children }: { theme: Theme; children: ReactNode }) {
  return <ThemeContext.Provider value={theme}>{children}</ThemeContext.Provider>;
}

export function useTheme(): Theme {
  return useContext(ThemeContext);
}

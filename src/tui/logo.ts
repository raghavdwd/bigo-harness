// 5-row pixel glyphs, each pixel rendered as two block chars.
const GLYPHS: Record<string, string[]> = {
  B: ["####", "#  #", "####", "#  #", "####"],
  I: ["###", " # ", " # ", " # ", "###"],
  G: [" ###", "#   ", "# ##", "#   ", " ###"],
  O: [" ###", "#  #", "#  #", "#  #", " ###"],
};

function expandRow(glyphRows: string[]): string {
  return glyphRows
    .map((row) => [...row].map((ch) => (ch === "#" ? "██" : "  ")).join(""))
    .join(" ");
}

export const BIGO_LOGO_LINES: string[] = [0, 1, 2, 3, 4].map((row) =>
  expandRow(["B", "I", "G", "O"].map((ch) => GLYPHS[ch][row])),
);

export const BIGO_LOGO_SHORT = "◆ BIGO";

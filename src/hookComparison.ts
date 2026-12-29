export function firstDifferentLine(installed: string, shipped: string): number {
  const minLength = Math.min(installed.length, shipped.length);
  let line = 1;
  for (let i = 0; i < minLength; i++) {
    if (installed[i] !== shipped[i]) {
      return line;
    }
    if (installed[i] === "\n") {
      line++;
    }
  }
  if (installed.length === shipped.length) {
    return 0;
  }
  return line;
}

/** Masked TTY secret prompt shared by the CLI commands; null when stdin is not an interactive terminal. */
export async function readMaskedSecret(prompt: string): Promise<string | null> {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") return null;
  process.stderr.write(prompt);
  return await new Promise<string>((resolve, reject) => {
    const bytes: string[] = [];
    const cleanup = () => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stderr.write("\n");
    };
    const onData = (chunk: Buffer | string) => {
      const text = String(chunk);
      for (const character of text) {
        if (character === "\r" || character === "\n") {
          cleanup();
          resolve(bytes.join(""));
          return;
        }
        if (character === "\u0003") {
          cleanup();
          reject(new Error("secret input cancelled"));
          return;
        }
        if (character === "\u007f" || character === "\b") bytes.pop();
        else if (character >= " ") bytes.push(character);
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.setEncoding("utf8");
    process.stdin.resume();
    process.stdin.on("data", onData);
  });
}

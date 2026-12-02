import process from "node:process";

export async function readStdin(limit: number): Promise<string> {
  process.stdin.setEncoding("utf8");
  let text = "";
  for await (const chunk of process.stdin) {
    text += String(chunk);
    if (text.length > limit) break;
  }
  return text;
}

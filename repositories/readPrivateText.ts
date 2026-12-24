import { readFile } from "node:fs";

// React's development Flight stream may include resolved I/O values. Keep the
// private text in the callback and expose only completion to the renderer.
export function readPrivateText(file: string, accept: (text: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    readFile(file, "utf8", (error, text) => {
      if (error) return reject(error);
      try {
        accept(text);
        resolve();
      } catch (cause) {
        reject(cause);
      }
    });
  });
}

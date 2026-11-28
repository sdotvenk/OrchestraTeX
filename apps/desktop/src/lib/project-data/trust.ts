import { invoke } from "@tauri-apps/api/core";

export function readReviewFile(
  projectPath: string,
  path: string,
  threadId?: string,
): Promise<string | null> {
  return invoke("read_review_file", { projectPath, path, threadId });
}

export function writeReviewFile(
  projectPath: string,
  path: string,
  expected: string | null,
  content: string,
): Promise<void> {
  return invoke("write_review_file", { projectPath, path, expected, content });
}

export function projectDataTrust(projectPath: string, path: string) {
  const key = `orchestratex:trusted-project-data:${JSON.stringify([projectPath, path])}`;
  const digest = async (text: string) =>
    JSON.stringify(
      Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
      ),
    );

  return {
    async matches(text: string | null) {
      const expected = localStorage.getItem(key);
      return text === null ? expected === null : expected === (await digest(text));
    },
    async accept(text: string | null) {
      if (text === null) localStorage.removeItem(key);
      else localStorage.setItem(key, await digest(text));
    },
  };
}

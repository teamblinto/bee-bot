import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// A home folder for tests that read other apps' files, never the real one.
export function fakeHome(cleanups: Array<() => void>) {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-home-"));
  cleanups.push(() => NodeFS.rmSync(home, { recursive: true, force: true }));
  return home;
}

export function writeFile(path: string, content: string | Buffer) {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content);
}

export const skillMd = (name: string, description = `Does ${name}.`) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\nSteps for ${name}.\n`;
